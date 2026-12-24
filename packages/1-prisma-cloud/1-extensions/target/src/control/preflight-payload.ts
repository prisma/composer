/**
 * What this extension's preflight hands the lowering, which reads it as
 * `LowerContext.preflight`. One payload carries either kind:
 *
 * - deploy: a JSON object holding `leftOutVariableNames`, which lists, by service
 *   address, the variables of files that assembly left out of the service's bundle;
 * - `prisma dev`: `dev:` followed by JSON naming the unset platform variables and an
 *   HMAC-SHA256 of the current value of each platform variable a service reads.
 *
 * A deploy payload always starts with `{`, so the prefix tells them apart.
 * Names and keyed hashes only, never a value.
 */

/** An HMAC of the platform variable's value under `prisma dev`. Undefined when unknown, and for a deploy. */
export type PlatformVariableVersion = (name: string) => string | undefined;

/** What this run's preflight returned, decoded for the lowering. */
export interface PreflightView {
  readonly platformVariableVersion: PlatformVariableVersion;
  /** The variables that a file left out of this service's bundle had set. Always empty under `prisma dev`. */
  leftOutVariableNames(address: string): readonly string[];
  /** The platform variables `prisma dev` found unset; their leaves are left out of the input document. Always empty for a deploy. */
  readonly absentVariables: ReadonlySet<string>;
}

export interface DeployPreflightPayload {
  /** By service address. */
  readonly leftOutVariableNames: Readonly<Record<string, readonly string[]>>;
}

export interface DevPreflightPayload {
  readonly absentVariables: readonly string[];
  readonly platformVariableVersions: Readonly<Record<string, string>>;
}

export type DecodedPreflightPayload =
  | { readonly kind: 'none' }
  | ({ readonly kind: 'deploy' } & DeployPreflightPayload)
  | {
      readonly kind: 'dev';
      readonly absentVariables: ReadonlySet<string>;
      readonly platformVariableVersions: ReadonlyMap<string, string>;
    };

const DEV_PAYLOAD_PREFIX = 'dev:';

const byName = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : 1);

export function serializeDeployPreflightPayload(
  payload: DeployPreflightPayload,
): string | undefined {
  const byService = Object.entries(payload.leftOutVariableNames);
  if (byService.length === 0) return undefined;
  return JSON.stringify({
    leftOutVariableNames: Object.fromEntries(
      byService
        .map(([address, names]): [string, string[]] => [address, [...new Set(names)].sort()])
        .sort(byName),
    ),
  });
}

export function serializeDevPreflightPayload(payload: DevPreflightPayload): string {
  return `${DEV_PAYLOAD_PREFIX}${JSON.stringify({
    absentVariables: [...new Set(payload.absentVariables)].sort(),
    platformVariableVersions: Object.fromEntries(
      Object.entries(payload.platformVariableVersions).sort(byName),
    ),
  })}`;
}

function isStringRecord(value: unknown): value is Readonly<Record<string, string>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((member) => typeof member === 'string')
  );
}

function isNamesByService(value: unknown): value is Readonly<Record<string, readonly string[]>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (names) => Array.isArray(names) && names.every((name) => typeof name === 'string'),
    )
  );
}

function parseJson(text: string, error: (reason: string) => Error): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw error(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Throws on a payload that does not parse: that is a framework bug, and guessing would hide it. */
export function decodePreflightPayload(payload: string | undefined): DecodedPreflightPayload {
  if (payload === undefined) return { kind: 'none' };
  if (payload.startsWith(DEV_PAYLOAD_PREFIX)) {
    const parsed = parseJson(payload.slice(DEV_PAYLOAD_PREFIX.length), devPayloadError);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('absentVariables' in parsed) ||
      !Array.isArray(parsed.absentVariables) ||
      !parsed.absentVariables.every((name: unknown) => typeof name === 'string') ||
      !('platformVariableVersions' in parsed) ||
      !isStringRecord(parsed.platformVariableVersions)
    ) {
      throw devPayloadError('it does not have the expected shape');
    }
    return {
      kind: 'dev',
      absentVariables: new Set<string>(parsed.absentVariables),
      platformVariableVersions: new Map(Object.entries(parsed.platformVariableVersions)),
    };
  }
  const parsed = parseJson(payload, deployPayloadError);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw deployPayloadError('it is not a JSON object');
  }
  if (!('leftOutVariableNames' in parsed) || !isNamesByService(parsed.leftOutVariableNames)) {
    throw deployPayloadError('its "leftOutVariableNames" does not hold lists of names by service');
  }
  return { kind: 'deploy', leftOutVariableNames: parsed.leftOutVariableNames };
}

const deployPayloadError = (reason: string): Error =>
  new Error(
    `prisma-cloud: the deploy check's payload could not be read: ${reason}. ` +
      'This is a Composer bug; deploying again will not fix it.',
  );

const devPayloadError = (reason: string): Error =>
  new Error(
    `prisma-cloud: the \`prisma dev\` check's payload could not be read: ${reason}. ` +
      'This is a Composer bug; running `prisma dev` again will not fix it.',
  );

/** The lowering's view of `LowerContext.preflight`, decoded once on first use. */
export function preflightView(payload: string | undefined): PreflightView {
  let decoded: DecodedPreflightPayload | undefined;
  const decode = () => (decoded ??= decodePreflightPayload(payload));
  const noVariables: ReadonlySet<string> = new Set();
  return {
    platformVariableVersion: (name) => {
      const sent = decode();
      return sent.kind === 'dev' ? sent.platformVariableVersions.get(name) : undefined;
    },
    leftOutVariableNames: (address) => {
      const sent = decode();
      return (sent.kind === 'deploy' ? sent.leftOutVariableNames[address] : undefined) ?? [];
    },
    get absentVariables() {
      const sent = decode();
      return sent.kind === 'dev' ? sent.absentVariables : noVariables;
    },
  };
}
