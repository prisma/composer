/**
 * Multi-space migration with a declared extension pack,
 * proven against a real local Postgres: the app space (widget contract) and
 * one synthetic pack space (`gadget`, the gadget contract) migrate in ONE
 * `applyOrmMigration` call —
 *
 *   - fresh DB: the ORM's aggregate pipeline replays the authored graph of
 *     BOTH spaces from empty and signs each space;
 *   - re-run: every space is at its head, so nothing is applied.
 *
 * The pack space is materialised the way `migration plan` would: on-disk
 * artefacts (`contract.json`, `refs/head.json`) plus an authored migration
 * package — the aggregate loader reads extension spaces from disk; the
 * descriptor declares the space and its head.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createPostgresControlClient } from '@prisma/orm-postgres/control';
import { computeMigrationHash } from '@prisma/orm-toolchain/migration-tools/hash';
import { writeMigrationPackage } from '@prisma/orm-toolchain/migration-tools/io';
import {
  emitContractSpaceArtifacts,
  spaceMigrationDirectory,
} from '@prisma/orm-toolchain/migration-tools/spaces';
import pg from 'pg';
import type { PnExtensionPack } from '../orm-config.ts';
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
import { authorWidgetInit, widgetHash } from './widget-migrations-fixture.ts';

const pgServer: TestPostgres | undefined = startTestPostgres();

if (pgServer === undefined) {
  console.warn(
    '[app-cloud] skipping pn extension-packs integration test: no Postgres available. ' +
      'Set STATE_TEST_DATABASE_URL or install initdb/pg_ctl on PATH.',
  );
}

const gadgetHash = targetStorageHash(gadgetContractJson);
const PACK_SPACE_ID = 'gadget';

/** The pack descriptor, as a published pack would ship it. */
const gadgetPack = {
  kind: 'extension',
  id: PACK_SPACE_ID,
  familyId: 'sql',
  targetId: 'postgres',
  version: '0.0.1',
  contractSpace: {
    contractJson: gadgetContractJson,
    migrations: [],
    headRef: { hash: gadgetHash, invariants: [] },
  },
  create: () => ({ familyId: 'sql', targetId: 'postgres' }),
} as unknown as PnExtensionPack;

/**
 * Materialise the pack space on disk under `migrationsDir/gadget/` — the
 * artefacts `migration plan` writes: the space contract, its head ref, and
 * the authored EMPTY → gadgetHash migration creating `"Gadget"`.
 */
async function materialisePackSpace(migrationsDir: string): Promise<void> {
  const contractDts = fs.readFileSync(
    path.join(import.meta.dir, 'fixtures', 'gadget-contract', 'emitted', 'contract.d.ts'),
    'utf8',
  );
  await emitContractSpaceArtifacts(migrationsDir, PACK_SPACE_ID, {
    contract: gadgetContractJson,
    contractDts,
    headRef: { hash: gadgetHash, invariants: [] },
  });

  const ops = [
    {
      id: 'table.Gadget',
      label: 'Create table "Gadget"',
      summary: 'Creates table "Gadget"',
      operationClass: 'additive' as const,
      target: {
        id: 'postgres',
        details: { schema: 'public', objectType: 'table', name: 'Gadget' },
      },
      precheck: [
        {
          description: 'ensure table "Gadget" does not exist',
          sql: 'SELECT (to_regclass($1)) IS NULL AS "result"',
          params: ['"public"."Gadget"'],
        },
      ],
      execute: [
        {
          description: 'create table "Gadget"',
          sql: 'CREATE TABLE "public"."Gadget" (\n  "id" character(36) NOT NULL,\n  "label" text NOT NULL,\n  PRIMARY KEY ("id")\n)',
          params: [],
        },
      ],
      postcheck: [
        {
          description: 'verify table "Gadget" exists',
          sql: 'SELECT (to_regclass($1)) IS NOT NULL AS "result"',
          params: ['"public"."Gadget"'],
        },
      ],
    },
  ];
  const meta = {
    from: null,
    to: gadgetHash,
    providedInvariants: [],
    createdAt: '2026-07-22T00:00:00.000Z',
  };
  await writeMigrationPackage(
    path.join(spaceMigrationDirectory(migrationsDir, PACK_SPACE_ID), '20260722T0001_init'),
    { ...meta, migrationHash: computeMigrationHash(meta, ops) },
    ops,
  );
}

async function readSignatures(url: string): Promise<readonly { space: string; hash: string }[]> {
  const client = createPostgresControlClient({ connection: url, extensions: [gadgetPack] });
  await client.connect();
  try {
    const signatures = await client.readAllSignatures();
    return [...signatures]
      .map(([space, { storageHash }]) => ({ space, hash: storageHash }))
      .sort((x, y) => x.space.localeCompare(y.space));
  } finally {
    await client.close();
  }
}

async function tableExists(url: string, table: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const res = await client.query('SELECT to_regclass($1) AS oid', [`"public"."${table}"`]);
    return res.rows[0]?.oid !== null;
  } finally {
    await client.end();
  }
}

describe.skipIf(pgServer === undefined)('applyOrmMigration with a declared extension pack', () => {
  if (pgServer === undefined) return;
  let migrationsDir: string;
  let db: TestDatabase;
  let url: string;

  beforeAll(async () => {
    migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-pn-pack-'));
    await authorWidgetInit(migrationsDir);
    await materialisePackSpace(migrationsDir);
    db = await createTestDatabase(pgServer.url);
    url = db.url;
  });
  afterAll(async () => {
    await db?.drop().catch(() => {});
    pgServer.stop();
    if (migrationsDir !== undefined) fs.rmSync(migrationsDir, { recursive: true, force: true });
  });

  const migrate = () =>
    applyOrmMigration({
      address: 'shop.db',
      url,
      contractJson: widgetContractJson,
      migrationsDir,
      configPath: path.join(migrationsDir, '..', 'prisma.config.ts'),
      targetRef: '@contract',
      extensionPacks: [gadgetPack],
    });

  test('fresh DB: the migrate replays BOTH spaces and signs each space', async () => {
    const outcome = await migrate();

    expect(outcome.signatureHash).toBe(widgetHash);
    expect(outcome.summary).toEqual(expect.any(String));
    expect(await readSignatures(url)).toEqual([
      { space: 'app', hash: widgetHash },
      { space: PACK_SPACE_ID, hash: gadgetHash },
    ]);
    expect(await tableExists(url, 'Widget')).toBe(true);
    expect(await tableExists(url, 'Gadget')).toBe(true);
  });

  test('re-run: every space is at its head, so nothing is applied', async () => {
    const outcome = await migrate();

    expect(outcome.summary).toBeUndefined();
    expect(await readSignatures(url)).toEqual([
      { space: 'app', hash: widgetHash },
      { space: PACK_SPACE_ID, hash: gadgetHash },
    ]);
  });
});
