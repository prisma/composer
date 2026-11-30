/**
 * The Prisma ORM migration step of the deploy lowering (ADR-0022): on every
 * deploy, the equivalent of `prisma db migrate --to <targetRef>` against the
 * database Composer provisioned. The ORM decides what is pending, checks the
 * ref's policies, and writes the advice of a failure; Composer adds one line
 * naming the database and the command it ran.
 *
 * Deploy-time only: imports `@prisma/orm-postgres/control`. Imported by the
 * deploy descriptors and this package's tests, never by the authoring entry.
 */

import * as path from 'node:path';
import { isStructuredError } from '@internal/foundation/errors';
import { createPostgresControlClient } from '@prisma/orm-postgres/control';
import { readRef } from '@prisma/orm-toolchain/migration-tools/refs';
import {
  APP_SPACE_ID,
  spaceMigrationDirectory,
  spaceRefsDirectory,
} from '@prisma/orm-toolchain/migration-tools/spaces';
import type { PnExtensionPack } from './orm-config.ts';
import { CONTRACT_TARGET_REF } from './orm-target-ref.ts';
import {
  isTransientConnectionError,
  normalizeSslMode,
  withConnectionRetry,
} from './pg-connection.ts';

/** What a migration that succeeded reports. */
export interface OrmMigrationOutcome {
  /** The application space's marker hash after the run. */
  readonly markerHash: string;
  /** The ORM's summary of what it changed; `undefined` when nothing was pending. */
  readonly summary: string | undefined;
}

/**
 * A check Composer makes before the ORM runs. `CONTRACT_INVALID`: the
 * contract carries no `storage.storageHash`. `CONTRACT_ARTIFACT_UNREADABLE`:
 * the emitted `contract.json` that `prisma.config.ts` names could not be
 * loaded. `CONTRACT_IDENTITY_MISMATCH`: its storage hash differs from the
 * contract the node was declared with.
 */
export type OrmMigrationFailureCode =
  | 'CONTRACT_INVALID'
  | 'CONTRACT_ARTIFACT_UNREADABLE'
  | 'CONTRACT_IDENTITY_MISMATCH';

/** A failure of one of Composer's own checks before the ORM runs. */
export class OrmMigrationError extends Error {
  readonly _tag = 'OrmMigrationError';
  readonly code: OrmMigrationFailureCode;
  constructor(code: OrmMigrationFailureCode, summary: string) {
    super(`Prisma ORM migrate (${code}): ${summary}`);
    this.name = 'OrmMigrationError';
    this.code = code;
  }
}

/** The contract's `storage.storageHash`, read defensively: `contractJson` crosses the boundary as `unknown`. */
export function targetStorageHash(contractJson: unknown): string {
  if (typeof contractJson === 'object' && contractJson !== null && 'storage' in contractJson) {
    const storage = contractJson.storage;
    if (typeof storage === 'object' && storage !== null && 'storageHash' in storage) {
      const hash = storage.storageHash;
      if (typeof hash === 'string' && hash.length > 0) return hash;
    }
  }
  throw new OrmMigrationError(
    'CONTRACT_INVALID',
    'the contract has no storage.storageHash — cannot determine the target schema version',
  );
}

/** The binary a Composer user runs the ORM's commands with. */
const BIN = 'prisma';

function withBin(text: unknown): unknown {
  return typeof text === 'string' ? text.replaceAll('{bin}', BIN) : text;
}

function nextActionWithBin(action: unknown): unknown {
  if (typeof action !== 'object' || action === null) return action;
  return Object.fromEntries(
    Object.entries(action).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map(withBin) : withBin(value),
    ]),
  );
}

/**
 * `error` and its cause chain, with the ORM's `{bin}` placeholder written as
 * `prisma`, the CLI Composer's commands run in, in every structured error of
 * the chain. Errors that are not structured are copied unchanged, so the
 * chain stays whole.
 */
function withBinInChain(error: unknown, seen: Set<unknown> = new Set()): unknown {
  if (!(error instanceof Error) || seen.has(error)) return error;
  seen.add(error);
  const structured = isStructuredError(error);
  const cause = error.cause === undefined ? undefined : withBinInChain(error.cause, seen);
  const copy = new Error(
    structured ? String(withBin(error.message)) : error.message,
    cause === undefined ? undefined : { cause },
  );
  const own = Object.entries(error).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'cause') return [];
    if (!structured) return [[key, value]];
    return [
      [
        key,
        key === 'nextActions' && Array.isArray(value)
          ? value.map(nextActionWithBin)
          : withBin(value),
      ],
    ];
  });
  copy.name = error.name;
  return Object.assign(copy, Object.fromEntries(own));
}

/**
 * The error a migration step fails with: one line naming the database and the
 * command Composer ran, caused by what the ORM failed with. An error the ORM
 * did not structure, such as a connection that never came up, is kept on the
 * line, since only a structured cause is shown under it.
 */
export function migrationFailure(address: string, targetRef: string, cause: unknown): Error {
  const line = `${address}: Composer ran prisma db migrate --to ${targetRef} on this database.`;
  if (isStructuredError(cause)) return new Error(line, { cause: withBinInChain(cause) });
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(`${line}\n${detail}`, { cause });
}

/** Whether `error`, or an error it was caused by, is a failure to connect. The ORM reports one as its own structured error, caused by the driver's. */
function isConnectionFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let link = error; typeof link === 'object' && link !== null && !seen.has(link); ) {
    if (isTransientConnectionError(link)) return true;
    seen.add(link);
    link = Reflect.get(link, 'cause');
  }
  return false;
}

/** How the run is retried while the database is still starting. Tests shorten it. */
export interface ConnectionRetry {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs the ORM's migrate to `targetRef` against the database at `url`. A
 * named ref is read with the ORM's own reader and handed over whole, its
 * policies included; `@contract` walks to the emitted contract. Consent to
 * change the database's policies is never given. Only a failure to connect is
 * retried; anything the ORM returns or throws fails at once.
 */
export async function applyOrmMigration(opts: {
  readonly address: string;
  readonly url: string;
  readonly contractJson: unknown;
  readonly migrationsDir: string;
  readonly configPath: string;
  readonly targetRef: string;
  readonly extensionPacks?: readonly PnExtensionPack[];
  readonly retry?: ConnectionRetry;
}): Promise<OrmMigrationOutcome> {
  try {
    return await withConnectionRetry(() => runMigration(opts), {
      ...opts.retry,
      shouldRetry: isConnectionFailure,
    });
  } catch (error) {
    throw migrationFailure(opts.address, opts.targetRef, error);
  }
}

async function runMigration(opts: {
  readonly url: string;
  readonly contractJson: unknown;
  readonly migrationsDir: string;
  readonly configPath: string;
  readonly targetRef: string;
  readonly extensionPacks?: readonly PnExtensionPack[];
}): Promise<OrmMigrationOutcome> {
  const named = opts.targetRef !== CONTRACT_TARGET_REF;
  const ref = named
    ? await readRef(
        spaceRefsDirectory(spaceMigrationDirectory(opts.migrationsDir, APP_SPACE_ID)),
        opts.targetRef,
      )
    : undefined;
  const cwd = process.cwd();
  const client = createPostgresControlClient({
    connection: normalizeSslMode(opts.url),
    extensions: opts.extensionPacks ?? [],
  });
  await client.connect();
  try {
    const result = await client.migrate({
      contract: opts.contractJson,
      migrationsDir: opts.migrationsDir,
      invocation: {
        cwd,
        configPath: path.relative(cwd, opts.configPath) || opts.configPath,
        dbGiven: true,
        rerunArgs: ['--to', opts.targetRef],
        ...(named ? { targetRef: opts.targetRef } : {}),
      },
      ...(ref === undefined
        ? {}
        : { target: { kind: 'ref', ref: { name: opts.targetRef, ...ref } } }),
    });
    if (!result.ok) throw result.failure;
    const { migrationsApplied, databasePoliciesUpdated, markerHash, summary } = result.value;
    const changed = migrationsApplied > 0 || (databasePoliciesUpdated?.length ?? 0) > 0;
    return { markerHash, summary: changed ? summary : undefined };
  } finally {
    await client.close();
  }
}
