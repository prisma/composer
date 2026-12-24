import { expect, test } from 'bun:test';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Prisma from '../exports/index.ts';
import { data, fakeManagementApi, page } from '../testing/fake-management-api.ts';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';

const CREATED_AT = '2026-12-01T00:00:00.000Z';

const ref = (collection: string, id: string) => ({
  id,
  url: `https://api.prisma.test/v1/${collection}/${id}`,
  name: id,
});

const newDatabase = (id: string, request: Record<string, string>) => ({
  ...ref('databases', id),
  type: 'database',
  name: String(request['name']),
  status: 'ready',
  createdAt: CREATED_AT,
  isDefault: false,
  defaultConnectionId: `con_${id}`,
  connections: [
    {
      ...ref('connections', `con_${id}`),
      type: 'connection',
      createdAt: CREATED_AT,
      kind: 'postgres',
      endpoints: {
        direct: { host: 'db.prisma.test', port: 5432, connectionString: 'postgres://direct' },
        pooled: { host: 'pool.prisma.test', port: 5432, connectionString: 'postgres://pooled' },
      },
      database: ref('databases', id),
    },
  ],
  project: ref('projects', 'proj_1'),
  region: { id: 'us-east-1', name: 'US East' },
  source: { type: 'empty' },
  branchId: 'proj_1-main',
  logicalId: String(request['logicalId']),
});

const mainBranch = {
  ...ref('branches', 'proj_1-main'),
  type: 'branch',
  gitName: 'main',
  isDefault: true,
  role: 'production',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  project: ref('projects', 'proj_1'),
};

test('a database deleted outside the deploy stays gone until its stack is destroyed and deployed again', async () => {
  const databases = new Map<string, ReturnType<typeof newDatabase>>();
  const writes: string[] = [];
  let count = 0;
  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() => {
      const url = new URL(path, 'https://api.prisma.test');
      if (method !== 'GET') writes.push(`${method} ${url.pathname}`);
      if (url.pathname.endsWith('/branches')) return page([mainBranch]);
      if (method === 'POST') {
        const database = newDatabase(`db_${++count}`, { ...Object(body) });
        databases.set(database.id, database);
        return data(database);
      }
      if (url.pathname.endsWith('/databases')) return page([...databases.values()]);
      const database = databases.get(url.pathname.split('/').at(-1) ?? '');
      return database
        ? data(database)
        : Response.json({ error: { code: 'not_found', message: 'gone' } }, { status: 404 });
    }),
  );
  const providers = Layer.effect(Prisma.Providers, Provider.collection([Prisma.Database])).pipe(
    Layer.provideMerge(Prisma.DatabaseProvider()),
    Layer.provideMerge(api),
  );
  const stack = scratchStack({ providers }, 'database-deleted-outside');
  const database = Prisma.Database('database', { project: 'proj_1', name: 'shop' });

  const created = await runScratch(stack.deploy(database));
  expect(databases.size).toBe(1);

  databases.clear();
  writes.length = 0;
  const redeployed = await runScratch(stack.deploy(database));

  expect(redeployed.databaseId).toBe(created.databaseId);
  expect(writes).toEqual([]);
  expect(databases.size).toBe(0);

  await runScratch(stack.destroy());
  await runScratch(stack.deploy(database));
  expect(writes).toEqual(['POST /v1/databases']);
});
