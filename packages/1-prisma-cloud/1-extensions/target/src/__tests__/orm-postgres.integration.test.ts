/**
 * The live proof: a hydrated Prisma ORM client round-trips a real query
 * against a real Postgres whose schema is at the `widget-contract` fixture's
 * contract.
 *
 * Schema is applied the faithful way — through Prisma ORM's own control
 * client (`createPostgresControlClient(...).dbInit({ mode: 'apply' })`), the
 * same machinery slice 2's deploy lowering will drive — rather than
 * hand-written SQL, so this exercises the real apply-and-sign path end to end.
 * (Pulling the control/CLI machinery into the TEST is fine; it never enters
 * the app bundle — that isolation is asserted separately in invariants.test.ts.)
 *
 * Environment-gated: skips cleanly when no Postgres is available locally (no
 * `STATE_TEST_DATABASE_URL` and no initdb/pg_ctl), throws on CI. See
 * postgres-harness.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createPostgresControlClient } from '@prisma/orm-postgres/control';
import pgClient from 'pg';
import type { PostgresBinding } from '../exports/orm.ts';
import { dataContract, postgres } from '../exports/orm.ts';
import type { Contract as WidgetContract } from './fixtures/widget-contract/emitted/contract.d.ts';
import widgetContractJson from './fixtures/widget-contract/emitted/contract.json' with {
  type: 'json',
};
import {
  createTestDatabase,
  startTestPostgres,
  type TestDatabase,
  type TestPostgres,
} from './postgres-harness.ts';

const pg: TestPostgres | undefined = startTestPostgres();

if (pg === undefined) {
  console.warn(
    '[app-cloud] skipping Prisma ORM integration test: no Postgres available. ' +
      'Set STATE_TEST_DATABASE_URL to point at one, or install initdb/pg_ctl ' +
      '(e.g. `brew install postgresql@15`) on PATH.',
  );
}

describe.skipIf(pg === undefined)('postgres hydrate — live round trip', () => {
  if (pg === undefined) return;

  // The wrapped, branded contract — the exact value both the resource and the
  // dependency reference. Typing it as WidgetContract makes the hydrated
  // binding's client `Client<WidgetContract>`, so the round-trip below is
  // type-checked.
  const contract = dataContract<WidgetContract>(widgetContractJson);
  let migrationsDir: string;
  let db: PostgresBinding<typeof contract>;
  // An owned database (not the shared `postgres`/`public`) so dbInit applies
  // onto an empty schema and the fixed-id insert can't collide with a prior run.
  let testDb: TestDatabase;

  beforeAll(async () => {
    // Bring the DB's schema to the contract via PN's control client — creates
    // the Widget table and writes the contract signature. `migrationsDir` is a
    // fresh empty dir: with no authored migrations and no extension spaces,
    // dbInit synthesizes the additive create-table plan for the single app
    // contract and signs it.
    migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-pn-mig-'));
    testDb = await createTestDatabase(pg.url);
    const url = testDb.url;
    const control = createPostgresControlClient({ connection: url });
    await control.connect();
    const result = await control.dbInit({
      contract: widgetContractJson,
      mode: 'apply',
      migrationsDir,
      invocation: { cwd: process.cwd(), configPath: undefined, dbGiven: false },
    });
    expect(result.ok).toBe(true);
    await control.close();

    // Hydrate the binding exactly as a service would: through the dependency
    // end's hydrate, given only the DB url.
    db = await postgres(contract).connection.hydrate({ url });
  });

  afterAll(async () => {
    await db?.client.close().catch(() => {});
    await testDb?.drop().catch(() => {});
    pg.stop();
    if (migrationsDir !== undefined) fs.rmSync(migrationsDir, { recursive: true, force: true });
  });

  test('inserts and reads back a Widget row through the typed client', async () => {
    const id = '11111111-1111-1111-1111-111111111111';

    const created = await db.client.orm.public.Widget.create({ id, name: 'gizmo' });
    // Typed result: the ORM row is the contract's Widget shape. Accessing
    // `.id`/`.name` compiles only because the binding's client is Client<WidgetContract>.
    expect<string>(created.id).toBe(id);
    expect(created.name).toBe('gizmo');

    const one = await db.client.orm.public.Widget.where({ id }).first();
    expect(one).not.toBeNull();
    expect(one?.name).toBe('gizmo');

    const all = await db.client.orm.public.Widget.all();
    expect(all).toHaveLength(1);
    expect<string | undefined>(all[0]?.id).toBe(id);
  });

  test('a client checks no signature at runtime unless the app turns the check on (ADR-0022)', async () => {
    const tampered = new pgClient.Client({ connectionString: testDb.url });
    await tampered.connect();
    await tampered.query(
      "UPDATE prisma.signatures SET core_hash = repeat('0', 64) WHERE space = 'app'",
    );
    await tampered.end();

    const printed: string[] = [];
    const original = { warn: console.warn, error: console.error, log: console.log };
    const capture = (...args: unknown[]) =>
      printed.push(
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
      );
    console.warn = capture;
    console.error = capture;
    console.log = capture;
    try {
      const unchecked = await postgres(contract).connection.hydrate({ url: testDb.url });
      await unchecked.client.orm.public.Widget.all();
      expect(printed.filter((line) => line.includes('SIGNATURE'))).toEqual([]);

      const checked = unchecked.clientWith({ verifyContractSignature: 'onFirstUse' });
      await checked.orm.public.Widget.all();
      expect(printed.some((line) => line.includes('SIGNATURE'))).toBe(true);
      await unchecked.client.close();
    } finally {
      Object.assign(console, original);
    }
  });
});
