/**
 * An app whose own tables share the auth module's database builds its client
 * with the auth runtime extension, against a real Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { dataContract, type PostgresBinding, postgres } from '@internal/prisma-cloud/orm';
import { createPostgresControlClient } from '@prisma/orm-postgres/control';
import authRuntime from '../exports/runtime.ts';
import { authPack } from '../pack/index.ts';
import { createPgAuthStore } from '../pg-auth-store.ts';
import type { Contract } from './fixtures/shared-app-contract/emitted/contract.d.ts';
import contractJson from './fixtures/shared-app-contract/emitted/contract.json' with {
  type: 'json',
};
import {
  createTestDatabase,
  SCHEMA_BOOTSTRAP_TIMEOUT_MS,
  startTestPostgres,
  type TestDatabase,
  type TestPostgres,
} from './postgres-harness.ts';

const pgServer: TestPostgres | undefined = startTestPostgres();

if (pgServer === undefined) {
  console.warn(
    '[auth] skipping shared-database integration test: no Postgres available. ' +
      'Set STATE_TEST_DATABASE_URL or install initdb/pg_ctl on PATH.',
  );
}

// Written beside the contract by `prisma contract emit`.
const migrationsDir = path.join(import.meta.dir, 'fixtures/shared-app-contract/emitted/migrations');

describe('the auth runtime extension', () => {
  test('has the id and version of the pack', () => {
    expect(authRuntime.id).toBe(authPack.id);
    expect(authRuntime.version).toBe(authPack.version);
  });
});

describe.skipIf(pgServer === undefined)('an app table beside the auth tables', () => {
  if (pgServer === undefined) return;
  const contract = dataContract<Contract>(contractJson);
  let testDb: TestDatabase;
  let db: PostgresBinding<typeof contract>;

  beforeAll(async () => {
    testDb = await createTestDatabase(pgServer.url);
    const control = createPostgresControlClient({
      connection: testDb.url,
      extensions: [authPack],
    });
    await control.connect();
    try {
      const result = await control.dbInit({
        contract: contractJson,
        mode: 'apply',
        migrationsDir,
        invocation: { cwd: process.cwd(), configPath: undefined, dbGiven: false },
      });
      if (!result.ok) throw new Error(`dbInit failed: ${result.failure.message}`);
    } finally {
      await control.close();
    }

    db = await postgres(contract).connection.hydrate({ url: testDb.url });
  }, SCHEMA_BOOTSTRAP_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.drop().catch(() => {});
    pgServer.stop();
  });

  test('a client built without the runtime extension is refused', () => {
    let refusal: unknown;
    try {
      void db.client;
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: 'RUNTIME.MISSING_EXTENSION_PACK' });
  });

  test("with it, the app writes and reads a row of its own table that references auth's user", async () => {
    await createPgAuthStore(testDb.url).createUser({
      id: 'user-1',
      name: 'Ada',
      email: 'ada@example.com',
      emailVerified: true,
      credential: null,
    });
    const client = db.clientWith({ extensions: [authRuntime] });

    await client.orm.public.Profile.create({ id: 'profile-1', bio: 'hello', userId: 'user-1' });

    const profile = await client.orm.public.Profile.where({ id: 'profile-1' }).first();
    expect(profile).toEqual({ id: 'profile-1', bio: 'hello', userId: 'user-1' });
    await client.close();
  });
});
