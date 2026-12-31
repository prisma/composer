import { expect, test } from 'bun:test';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Prisma from '../exports/index.ts';
import { data, fakeManagementApi, page } from '../testing/fake-management-api.ts';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';

/** A platform that makes the first Connection it is asked for, and then answers with an error. */
function platformThatLosesTheFirstResponse() {
  const connections = new Map<string, { id: string; variables: unknown }>();
  const writes: string[] = [];
  let made = 0;

  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() => {
      if (method === 'GET') return page([...connections.values()]);
      writes.push(`${method} ${path}`);
      if (method === 'DELETE') {
        connections.delete(path.replace(/^\/v1\/connections\/|\?.*$/g, ''));
        return new Response(null, { status: 204 });
      }
      const { databaseId, serviceId, name, variables } = Object(body);
      made += 1;
      const connection = {
        id: `con_${made}`,
        name,
        database: { id: databaseId },
        service: { id: serviceId, name: 'shop.web' },
        variables,
      };
      connections.set(connection.id, connection);
      return made === 1
        ? Response.json({ error: { code: 'internal', message: 'No answer.' } }, { status: 500 })
        : data(connection);
    }),
  );
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([Prisma.ServiceConnection]),
  ).pipe(Layer.provideMerge(Prisma.ServiceConnectionProvider()), Layer.provideMerge(api));
  return { connections, writes, providers };
}

const connectionThatFills = (key: string) =>
  Prisma.ServiceConnection('connection', {
    service: 'app_1',
    database: 'db_1',
    name: 'shop.web',
    variables: [{ key, endpoint: 'direct' }],
  });

test('a connection whose create response was lost is kept by the next deploy', async () => {
  const { providers, connections, writes } = platformThatLosesTheFirstResponse();
  const stack = scratchStack({ providers }, 'lost-response');

  await expect(runScratch(stack.deploy(connectionThatFills('DATABASE_URL')))).rejects.toThrow();
  const connected = await runScratch(stack.deploy(connectionThatFills('DATABASE_URL')));

  expect([...connections.keys()]).toEqual([connected.connectionId]);
  expect(writes).toEqual(['POST /v1/connections']);
});

test('a connection whose create response was lost is made again when it now fills other variables', async () => {
  const { providers, connections, writes } = platformThatLosesTheFirstResponse();
  const stack = scratchStack({ providers }, 'lost-response-changed');

  await expect(runScratch(stack.deploy(connectionThatFills('DATABASE_URL')))).rejects.toThrow();
  await runScratch(stack.deploy(connectionThatFills('OTHER_URL')));

  expect([...connections.values()].map(({ variables }) => variables)).toEqual([
    [{ key: 'OTHER_URL', endpoint: 'direct' }],
  ]);
  expect(writes).toEqual([
    'POST /v1/connections',
    'DELETE /v1/connections/con_1?redeploy=false',
    'POST /v1/connections',
  ]);
});
