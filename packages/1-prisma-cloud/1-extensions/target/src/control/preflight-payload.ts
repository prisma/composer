/**
 * What this extension's `prisma dev` preflight hands the lowering, which reads
 * it as `LowerContext.preflight`: `dev:` followed by JSON naming the unset
 * platform variables and an HMAC-SHA256 of the current value of each platform
 * variable a service reads. Names and keyed hashes only, never a value.
 * A deploy hands over nothing.
 */

/** An HMAC of the platform variable's value under `prisma dev`. Undefined when unknown, and for a deploy. */
export type PlatformVariableVersion = (name: string) => string | undefined;

/** What this run's preflight returned, decoded for the lowering. */
export interface PreflightView {
  readonly platformVariableVersion: PlatformVariableVersion;
  /** The platform variables `prisma dev` found unset; their leaves are left out of the input document. Always empty for a deploy. */
  readonly absentVariables: ReadonlySet<string>;
}

export interface DevPreflightPayload {
  readonly absentVariables: readonly string[];
  readonly platformVariableVersions: Readonly<Record<string, string>>;
}

export type DecodedPreflightPayload =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'dev';
      readonly absentVariables: ReadonlySet<string>;
      readonly platformVariableVersions: ReadonlyMap<string, string>;
    };

const DEV_PAYLOAD_PREFIX = 'dev:';

const byName = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : 1);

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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw payloadError(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Throws on a payload that does not parse: that is a framework bug, and guessing would hide it. */
export function decodePreflightPayload(payload: string | undefined): DecodedPreflightPayload {
  if (payload === undefined) return { kind: 'none' };
  if (!payload.startsWith(DEV_PAYLOAD_PREFIX)) {
    throw payloadError(`it does not start with "${DEV_PAYLOAD_PREFIX}"`);
  }
  const parsed = parseJson(payload.slice(DEV_PAYLOAD_PREFIX.length));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('absentVariables' in parsed) ||
    !Array.isArray(parsed.absentVariables) ||
    !parsed.absentVariables.every((name: unknown) => typeof name === 'string') ||
    !('platformVariableVersions' in parsed) ||
    !isStringRecord(parsed.platformVariableVersions)
  ) {
    throw payloadError('it does not have the expected shape');
  }
  return {
    kind: 'dev',
    absentVariables: new Set<string>(parsed.absentVariables),
    platformVariableVersions: new Map(Object.entries(parsed.platformVariableVersions)),
  };
}

const payloadError = (reason: string): Error =>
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
    get absentVariables() {
      const sent = decode();
      return sent.kind === 'dev' ? sent.absentVariables : noVariables;
    },
  };
}
