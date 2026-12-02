/**
 * The migration step against a real local Postgres: Composer runs the ORM's
 * migrate to the node's `targetRef` and reports the ORM's result. Skips
 * without a local Postgres; CI runs it against the wired service.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createPostgresControlClient } from '@prisma/orm-postgres/control';
import { computeMigrationHash } from '@prisma/orm-toolchain/migration-tools/hash';
import { writeMigrationPackage } from '@prisma/orm-toolchain/migration-tools/io';
import { readRef, writeRef } from '@prisma/orm-toolchain/migration-tools/refs';
import {
  APP_SPACE_ID,
  spaceMigrationDirectory,
  spaceRefsDirectory,
} from '@prisma/orm-toolchain/migration-tools/spaces';
import { applyOrmMigration, targetStorageHash } from '../orm-migrate.ts';
import gadgetContractJson from './fixtures/gadget-contract/emitted/contract.json' with {
  type: 'json',
};
import widgetContractJson from './fixtures/widget-contract/emitted/contract.json' with {
  type: 'json',
};
import {
  createTestDatabase,
  startTestPostgres,
  type TestDatabase,
  type TestPostgres,
} from './postgres-harness.ts';
import {
  authorWidgetBackfill,
  authorWidgetInit,
  BACKFILL_INVARIANT,
  widgetHash,
} from './widget-migrations-fixture.ts';

const pg: TestPostgres | undefined = startTestPostgres();

if (pg === undefined) {
  console.warn(
    '[app-cloud] skipping Prisma ORM migrate integration test: no Postgres available. ' +
      'Set STATE_TEST_DATABASE_URL or install initdb/pg_ctl on PATH.',
  );
}

const configPath = path.join(
  import.meta.dir,
  'fixtures',
  'widget-contract',
  'source',
  'prisma.config.ts',
);

const DEFAULT_POLICIES = {
  change: ['migrate', 'reconcile'],
  dataProtection: {
    dataLoss: 'data-loss-with-consent',
    accessWidening: 'access-widening-with-consent',
  },
} as const;

async function readSignatureOf(
  url: string,
): Promise<{ storageHash: string; invariants: readonly string[] } | null> {
  const client = createPostgresControlClient({ connection: url });
  await client.connect();
  try {
    const signature = await client.readSignature();
    return signature === null
      ? null
      : { storageHash: signature.storageHash, invariants: signature.invariants };
  } finally {
    await client.close();
  }
}

/** Fails the test unless `run` rejects; the rejection, for assertions. */
async function failureOf(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`rejected with a non-error: ${String(error)}`);
  }
  throw new Error('expected the migration to fail');
}

function structuredCause(error: Error): {
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
  readonly nextActions?: readonly { readonly label: string; readonly command?: string }[];
} {
  const cause = error.cause;
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) {
    throw new Error(`no structured cause: ${error.message}`);
  }
  return cause as never;
}

describe.skipIf(pg === undefined)('applyOrmMigration', () => {
  if (pg === undefined) return;
  let migrationsDir: string;
  let refsDir: string;
  const databases: TestDatabase[] = [];
  const freshDatabase = async (): Promise<string> => {
    const db = await createTestDatabase(pg.url);
    databases.push(db);
    return db.url;
  };
  const migrate = (url: string, targetRef: string, sleeps: number[] = []) =>
    applyOrmMigration({
      address: 'shop.db',
      url,
      contractJson: widgetContractJson,
      migrationsDir,
      configPath,
      targetRef,
      retry: { attempts: 3, delayMs: 1, sleep: async (ms) => void sleeps.push(ms) },
    });

  beforeAll(async () => {
    migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-pn-mig-'));
    await authorWidgetInit(migrationsDir);
    await authorWidgetBackfill(migrationsDir);
    refsDir = spaceRefsDirectory(spaceMigrationDirectory(migrationsDir, APP_SPACE_ID));
  });
  afterAll(async () => {
    for (const db of databases) await db.drop().catch(() => {});
    pg.stop();
    if (migrationsDir !== undefined) fs.rmSync(migrationsDir, { recursive: true, force: true });
  });

  test("@contract migrates a fresh database and reports the ORM's summary; a second run has nothing pending and applies nothing", async () => {
    const url = await freshDatabase();

    const first = await migrate(url, '@contract');
    expect(first.signatureHash).toBe(widgetHash);
    expect(first.summary).toEqual(expect.any(String));

    const second = await migrate(url, '@contract');
    expect(second).toEqual({ signatureHash: widgetHash, summary: undefined });
    expect((await readSignatureOf(url))?.storageHash).toBe(widgetHash);
  });

  test('a named ref is handed to the ORM with its invariants, so the ORM applies the data step it requires', async () => {
    const url = await freshDatabase();
    await migrate(url, '@contract');

    const outcome = await migrate(url, 'with-backfill');

    expect(outcome.summary).toEqual(expect.any(String));
    expect((await readSignatureOf(url))?.invariants).toContain(BACKFILL_INVARIANT);
  });

  test('a ref whose policies match the database runs', async () => {
    await writeRef(refsDir, 'matching', {
      hash: widgetHash,
      invariants: [BACKFILL_INVARIANT],
      policies: DEFAULT_POLICIES,
    });
    const url = await freshDatabase();
    await migrate(url, '@contract');

    await migrate(url, 'matching');

    expect((await readSignatureOf(url))?.invariants).toContain(BACKFILL_INVARIANT);
  });

  test("a ref whose policies differ fails with the ORM's MIGRATION.POLICY_MISMATCH and changes nothing, until whoever administers the database applies them", async () => {
    await writeRef(refsDir, 'locked', {
      hash: widgetHash,
      invariants: [BACKFILL_INVARIANT],
      policies: { change: ['migrate'] },
    });
    const url = await freshDatabase();
    await migrate(url, '@contract');
    const before = await readSignatureOf(url);

    const refused = await failureOf(() => migrate(url, 'locked'));

    expect(refused.message).toBe(
      'shop.db: Composer ran prisma db migrate --to locked on this database.',
    );
    expect(structuredCause(refused).code).toBe('MIGRATION.POLICY_MISMATCH');
    expect((structuredCause(refused) as { readonly why?: string }).why).toContain(
      'locked declares change: migrate',
    );
    expect(await readSignatureOf(url)).toEqual(before);

    const client = createPostgresControlClient({ connection: url });
    await client.connect();
    try {
      const applied = await client.migrate({
        contract: widgetContractJson,
        migrationsDir,
        invocation: { cwd: process.cwd(), configPath: undefined, dbGiven: true },
        target: { kind: 'ref', ref: { name: 'locked', ...(await readRef(refsDir, 'locked')) } },
        permitPolicyChange: true,
      });
      expect(applied.ok).toBe(true);
    } finally {
      await client.close();
    }

    await migrate(url, 'locked');

    // The policies now in force are enforced: `change: migrate` refuses a reconcile such as `db update`.
    const enforcing = createPostgresControlClient({ connection: url });
    await enforcing.connect();
    try {
      const reconcile = await enforcing.dbUpdate({
        contract: widgetContractJson,
        mode: 'plan',
        migrationsDir,
        invocation: { cwd: process.cwd(), configPath: undefined, dbGiven: true },
        answerQuestions: (async () => []) as never,
      });
      expect(reconcile.ok).toBe(false);
      if (!reconcile.ok) expect(reconcile.failure.code).toBe('MIGRATION.CHANGE_POLICY_FORBIDS');
    } finally {
      await enforcing.close();
    }
  });

  test('a new database whose ref declares policies other than the defaults fails its first deploy, until whoever administers the database applies them', async () => {
    await writeRef(refsDir, 'locked-from-start', {
      hash: widgetHash,
      invariants: [],
      policies: { change: ['migrate'] },
    });
    const url = await freshDatabase();

    const refused = await failureOf(() => migrate(url, 'locked-from-start'));

    expect(structuredCause(refused).code).toBe('MIGRATION.POLICY_MISMATCH');
    expect(await readSignatureOf(url)).toBeNull();
  });

  test("a failure's advised re-run carries --to <targetRef>, and the ORM's {bin} reads prisma", async () => {
    const invariant = 'never-holds';
    const ops = [
      {
        id: `data_migration.${invariant}`,
        label: `Data transform: ${invariant}`,
        operationClass: 'data' as const,
        invariantId: invariant,
        target: { id: 'postgres' },
        precheck: [
          { description: 'a check that fails', sql: 'SELECT false AS "result"', params: [] },
        ],
        execute: [{ description: 'nothing', sql: 'SELECT 1', params: [] }],
        postcheck: [],
      },
    ];
    const meta = {
      from: widgetHash,
      to: widgetHash,
      providedInvariants: [invariant],
      createdAt: '2026-07-12T00:00:09.000Z',
    };
    await writeMigrationPackage(
      path.join(spaceMigrationDirectory(migrationsDir, APP_SPACE_ID), '20260712T0009_never'),
      { ...meta, migrationHash: computeMigrationHash(meta, ops) },
      ops,
    );
    await writeRef(refsDir, 'drifted', { hash: widgetHash, invariants: [invariant] });
    const url = await freshDatabase();
    await migrate(url, '@contract');

    const failure = structuredCause(await failureOf(() => migrate(url, 'drifted')));

    const advice = JSON.stringify(failure);
    expect(advice).toContain('prisma db migrate --to drifted');
    expect(advice).not.toContain('{bin}');
  });

  test("a database whose signature is outside the migration graph fails with the ORM's MIGRATION.SIGNATURE_NOT_IN_GRAPH, its why and next actions, and no advice of Composer's", async () => {
    const url = await freshDatabase();
    await migrate(url, '@contract');
    const otherGraph = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-pn-other-'));
    try {
      const refused = await failureOf(() =>
        applyOrmMigration({
          address: 'shop.db',
          url,
          contractJson: gadgetContractJson,
          migrationsDir: otherGraph,
          configPath,
          targetRef: '@contract',
          retry: { attempts: 1 },
        }),
      );

      expect(refused.message).toBe(
        'shop.db: Composer ran prisma db migrate --to @contract on this database.',
      );
      const cause = structuredCause(refused) as ReturnType<typeof structuredCause> & {
        readonly why?: string;
      };
      expect(cause.code).toBe('MIGRATION.SIGNATURE_NOT_IN_GRAPH');
      expect(cause.why).toContain(widgetHash);
      const dbUpdate = cause.nextActions
        ?.map(({ command }) => command ?? '')
        .find((command) => command.startsWith('prisma db update --config '));
      expect(dbUpdate).toContain(configPath);
      expect(dbUpdate?.endsWith(' --db <url>')).toBe(true);
      expect(JSON.stringify(refused.cause)).not.toMatch(/\{bin\}|Iterating locally|only replays/);
      expect((await readSignatureOf(url))?.storageHash).toBe(widgetHash);
    } finally {
      fs.rmSync(otherGraph, { recursive: true, force: true });
    }
  });

  test("a ref that cannot be read fails with the ORM's error, with prisma in its advice", async () => {
    const url = await freshDatabase();

    const failure = structuredCause(await failureOf(() => migrate(url, 'nope')));

    expect(failure.code).toBe('MIGRATION.UNKNOWN_REF');
    expect(failure.fix).toContain('prisma migration ref set nope');
  });

  test('an error the ORM returns is not retried', async () => {
    await writeRef(refsDir, 'elsewhere', {
      hash: targetStorageHash(gadgetContractJson),
      invariants: [],
    });
    const url = await freshDatabase();
    const sleeps: number[] = [];

    await failureOf(() => migrate(url, 'elsewhere', sleeps));

    expect(sleeps).toEqual([]);
  });

  test("a database that refuses connections is retried, then fails with the ORM's connection error", async () => {
    const port = await new Promise<number>((resolve) => {
      const server = net.createServer();
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        server.close(() =>
          resolve(typeof address === 'object' && address !== null ? address.port : 0),
        );
      });
    });
    const sleeps: number[] = [];

    const failure = await failureOf(() =>
      migrate(`postgres://postgres@127.0.0.1:${port}/none`, '@contract', sleeps),
    );

    expect(sleeps).toHaveLength(2);
    expect(failure.message).toBe(
      'shop.db: Composer ran prisma db migrate --to @contract on this database.',
    );
    expect(structuredCause(failure).code).toBe('DRIVER.CONNECTION_FAILED');
  });
});
