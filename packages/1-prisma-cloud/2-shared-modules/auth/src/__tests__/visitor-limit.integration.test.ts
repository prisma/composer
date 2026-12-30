/** Each visitor of an app has their own rate limits, and nobody can choose the address they are counted by. */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { HTTP_ACCEPTED_KEYS_ENV } from '@internal/http/connection-key';
import { makeClient, RPC_ACCEPTED_KEYS_ENV } from '@internal/service-rpc';
import { authAdminContract } from '../contract.ts';
import type { LocalAuthServer } from '../execution/testing.ts';
import { startLocalAuthServer } from '../execution/testing.ts';
import { authProxy } from '../proxy.ts';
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
    '[auth] skipping visitor-limit integration test: no Postgres available. ' +
      'Set STATE_TEST_DATABASE_URL or install initdb/pg_ctl on PATH.',
  );
}

const SERVICE_KEY = 'the-key-the-deploy-issued';
const ACCEPTED_KEYS = JSON.stringify([SERVICE_KEY]);
const RPC_KEY = 'the-key-of-an-rpc-connection';
const EMAIL = 'ada@example.com';
const PASSWORD = 'correct-horse-battery';

describe.skipIf(pgServer === undefined)('rate limits for the visitors of an app', () => {
  if (pgServer === undefined) return;
  let db: TestDatabase;
  let server: LocalAuthServer;
  let proxy: (request: Request) => Promise<Response>;
  let userId: string;
  let addresses = 0;
  const realAcceptedKeys = process.env[HTTP_ACCEPTED_KEYS_ENV];
  const realRpcKeys = process.env[RPC_ACCEPTED_KEYS_ENV];

  const provision = (acceptedKeys: string | undefined) => {
    if (acceptedKeys === undefined) delete process.env[HTTP_ACCEPTED_KEYS_ENV];
    else process.env[HTTP_ACCEPTED_KEYS_ENV] = acceptedKeys;
  };
  // Better Auth's counters live as long as the process, so every test counts by addresses of its own.
  const newAddress = () => `10.30.0.${++addresses}`;

  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    new Request(`${server.url}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: server.url, ...headers },
      body: JSON.stringify(body),
    });
  const signIn = (password: string, headers: Record<string, string>) =>
    post('/sign-in/email', { email: EMAIL, password }, headers);
  /** What the platform's edge adds to a visitor's request to the app. */
  const throughApp = (address: string, headers: Record<string, string> = {}) => ({
    ...headers,
    'prisma-connecting-ip': address,
  });
  const statusesOf = async (count: number, send: () => Promise<Response>) => {
    const statuses: number[] = [];
    for (let i = 0; i < count; i++) {
      const response = await send();
      await response.arrayBuffer();
      statuses.push(response.status);
    }
    return statuses;
  };
  const sessionAddresses = async () => {
    const admin = makeClient(authAdminContract, server.url, { serviceKey: RPC_KEY });
    const { sessions } = await admin.listSessions({ userId });
    return sessions.map((session) => session.ipAddress);
  };

  beforeAll(async () => {
    db = await createTestDatabase(pgServer.url);
    server = await startLocalAuthServer({ databaseUrl: db.url });
    provision(ACCEPTED_KEYS);
    process.env[RPC_ACCEPTED_KEYS_ENV] = JSON.stringify([RPC_KEY]);
    proxy = await authProxy().connection.hydrate({ url: server.url, serviceKey: SERVICE_KEY });
    const admin = makeClient(authAdminContract, server.url, { serviceKey: RPC_KEY });
    const created = await admin.createUser({
      email: EMAIL,
      name: 'Ada',
      password: PASSWORD,
      emailVerified: true,
    });
    userId = created.user.id;
  }, SCHEMA_BOOTSTRAP_TIMEOUT_MS);
  beforeEach(() => provision(ACCEPTED_KEYS));
  afterAll(async () => {
    provision(realAcceptedKeys);
    if (realRpcKeys === undefined) delete process.env[RPC_ACCEPTED_KEYS_ENV];
    else process.env[RPC_ACCEPTED_KEYS_ENV] = realRpcKeys;
    await server?.stop();
    await db?.drop().catch(() => {});
    pgServer.stop();
  });

  test('a visitor who runs into the sign-in limit keeps nobody else out', async () => {
    const guesser = newAddress();
    const visitor = newAddress();
    expect(await statusesOf(4, () => proxy(signIn('a-wrong-guess', throughApp(guesser))))).toEqual([
      401, 401, 401, 429,
    ]);

    expect((await proxy(signIn(PASSWORD, throughApp(visitor)))).status).toBe(200);
    expect(await sessionAddresses()).toContain(visitor);
  });

  test.each([
    ['through the proxy', (request: Request) => proxy(request)],
    ['directly', (request: Request) => fetch(request)],
  ])('the fourth quick sign-in %s says how long to wait in Retry-After', async (_, send) => {
    const address = newAddress();
    const guess = () => send(signIn('a-wrong-guess', { 'prisma-connecting-ip': address }));
    for (let i = 0; i < 3; i++) {
      const answer = await guess();
      expect(answer.status).toBe(401);
      expect(answer.headers.has('retry-after')).toBe(false);
    }
    const refused = await guess();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('content-type')).toBe('text/plain;charset=utf-8');
    expect(refused.headers.get('retry-after')).toMatch(/^[1-9][0-9]*$/);
    expect(refused.headers.get('retry-after')).toBe(refused.headers.get('x-retry-after'));
  });

  test('a visitor who runs into the password reset limit keeps nobody else out', async () => {
    const reset = (address: string) =>
      proxy(post('/request-password-reset', { email: EMAIL }, throughApp(address)));
    const guesser = newAddress();
    expect(await statusesOf(4, () => reset(guesser))).toEqual([200, 200, 200, 429]);
    expect((await reset(newAddress())).status).toBe(200);
  });

  test("a browser's own copy of our headers changes nothing", async () => {
    const address = newAddress();
    const statuses = await statusesOf(4, () =>
      proxy(
        signIn(
          'a-wrong-guess',
          throughApp(address, {
            'x-composer-client-address': newAddress(),
            'x-composer-service-key': 'a-guessed-key',
          }),
        ),
      ),
    );
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  test.each([
    ['no key', undefined],
    ['a wrong key', 'a-guessed-key'],
    ['the key of an rpc connection', RPC_KEY],
  ])(
    'a direct caller with a new address for each guess and %s is still counted',
    async (_, key) => {
      const caller = newAddress();
      const statuses = await statusesOf(4, () =>
        fetch(
          signIn('a-wrong-guess', {
            'prisma-connecting-ip': caller,
            'x-composer-client-address': newAddress(),
            ...(key === undefined ? {} : { 'x-composer-service-key': key }),
          }),
        ),
      );
      expect(statuses).toEqual([401, 401, 401, 429]);
    },
  );

  test.each([
    ['unset', undefined],
    ['empty', '[]'],
    ['unreadable', 'not-json{'],
  ])('no address is believed while the accepted set is %s', async (_, acceptedKeys) => {
    provision(acceptedKeys);
    const caller = newAddress();
    const statuses = await statusesOf(4, () =>
      fetch(
        signIn('a-wrong-guess', {
          'prisma-connecting-ip': caller,
          'x-composer-client-address': newAddress(),
          'x-composer-service-key': SERVICE_KEY,
        }),
      ),
    );
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  test.each(['getSession', 'listUsers'])(
    "the proxy's key does not open the rpc method %s",
    async (method) => {
      const statusWith = async (key: string) =>
        (
          await fetch(`${server.url}/rpc/${method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
            body: JSON.stringify(method === 'getSession' ? { token: 'none' } : {}),
          })
        ).status;
      expect(await statusWith(SERVICE_KEY)).toBe(401);
      expect(await statusWith(RPC_KEY)).toBe(200);
    },
  );

  test('an address that is not valid gets no counter of its own', async () => {
    let attempts = 0;
    const statuses = await statusesOf(4, () =>
      proxy(
        post(
          '/request-password-reset',
          { email: EMAIL },
          throughApp(`not-an-address-${++attempts}`),
        ),
      ),
    );
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  test('sign-in works without a visitor address, as under prisma dev', async () => {
    expect((await proxy(signIn(PASSWORD, {}))).status).toBe(200);
  });

  test('the key is in no response and no log', async () => {
    const methods = ['debug', 'error', 'info', 'log', 'warn'] as const;
    const spies = methods.map((method) => spyOn(console, method).mockImplementation(() => {}));
    try {
      const unreachable = await authProxy().connection.hydrate({
        url: 'http://127.0.0.1:1',
        serviceKey: SERVICE_KEY,
      });
      const address = newAddress();
      const responses = [await proxy(signIn(PASSWORD, throughApp(address)))];
      for (let i = 0; i < 3; i++) {
        responses.push(await proxy(signIn('a-wrong-guess', throughApp(address))));
      }
      responses.push(await unreachable(signIn(PASSWORD, throughApp(address))));
      expect(responses.map((response) => response.status)).toEqual([200, 401, 401, 429, 502]);

      for (const response of responses) {
        expect(JSON.stringify([...response.headers])).not.toContain(SERVICE_KEY);
        expect(await response.text()).not.toContain(SERVICE_KEY);
      }
      const logged = spies.flatMap((spy) => spy.mock.calls);
      expect(logged.length).toBeGreaterThan(0);
      expect(Bun.inspect(logged)).not.toContain(SERVICE_KEY);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
