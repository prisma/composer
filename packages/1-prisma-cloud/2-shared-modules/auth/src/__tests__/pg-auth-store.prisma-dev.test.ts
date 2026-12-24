/**
 * `pg-auth-store` against the local Postgres that `prisma dev` runs, which keeps
 * running while an auth service restarts: the restarted service must be able to
 * run its first queries again.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startPrismaDevServer } from '@prisma/dev';
import { ensureLocalAuthSchema } from '../execution/local-schema.ts';
import { createPgAuthStore } from '../pg-auth-store.ts';

let server: Awaited<ReturnType<typeof startPrismaDevServer>>;

beforeAll(async () => {
  server = await startPrismaDevServer({
    name: `auth-test-${crypto.randomUUID()}`,
    persistenceMode: 'stateless',
  });
  await ensureLocalAuthSchema(server.database.connectionString);
}, 60_000); // a cold CI runner boots @prisma/dev well past the 5s default

afterAll(async () => {
  await server?.close();
});

test('a restarted process runs its first query again', async () => {
  const url = server.database.connectionString;
  expect(await createPgAuthStore(url).getSession('none')).toBeNull(); // first boot
  expect(await createPgAuthStore(url).getSession('none')).toBeNull();
});
