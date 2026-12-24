/**
 * `pg-outbox-store` against the local Postgres that `prisma dev` runs, which keeps
 * running while a mail service restarts: the restarted service must be able to
 * run its first queries again.
 */
import { afterAll, beforeAll, test } from 'bun:test';
import { startPrismaDevServer } from '@prisma/dev';
import { createPgOutboxStore } from '../pg-outbox-store.ts';

let server: Awaited<ReturnType<typeof startPrismaDevServer>>;

beforeAll(async () => {
  server = await startPrismaDevServer({
    name: `email-test-${crypto.randomUUID()}`,
    persistenceMode: 'stateless',
  });
}, 60_000); // a cold CI runner boots @prisma/dev well past the 5s default

afterAll(async () => {
  await server?.close();
});

test('a restarted process boots the store again', async () => {
  const url = server.database.connectionString;
  await createPgOutboxStore(url); // first boot
  await createPgOutboxStore(url); // restart
});
