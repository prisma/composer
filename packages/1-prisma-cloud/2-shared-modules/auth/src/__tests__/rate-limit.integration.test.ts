/**
 * Which paths the auth service limits, over the real Better Auth handler.
 * Every request of a test comes from one address, as every visitor's does
 * once an app proxies it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { makeClient } from '@internal/service-rpc';
import { authAdminContract } from '../contract.ts';
import type { LocalAuthServer } from '../execution/testing.ts';
import { startLocalAuthServer } from '../execution/testing.ts';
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
    '[auth] skipping rate-limit integration test: no Postgres available. ' +
      'Set STATE_TEST_DATABASE_URL or install initdb/pg_ctl on PATH.',
  );
}

const EMAIL = 'ada@example.com';
const PASSWORD = 'correct-horse-battery';
const BLANKET_LIMIT = 100;

describe.skipIf(pgServer === undefined)('rate limits when all visitors share one address', () => {
  if (pgServer === undefined) return;
  let db: TestDatabase;
  let server: LocalAuthServer;
  let cookie: string;

  const send = (path: string, init: RequestInit, address = '10.10.0.20') =>
    fetch(`${server.url}/api/auth${path}`, {
      ...init,
      headers: {
        'x-forwarded-for': address,
        origin: server.url,
        ...(init.headers as Record<string, string>),
      },
    });
  const post = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const statusesOf = async (count: number, request: () => Promise<Response>) => {
    const statuses: number[] = [];
    for (let i = 0; i < count; i++) {
      const response = await request();
      await response.arrayBuffer();
      statuses.push(response.status);
    }
    return statuses;
  };
  const allOk = (count: number) => Array.from({ length: count }, () => 200);

  beforeAll(async () => {
    db = await createTestDatabase(pgServer.url);
    server = await startLocalAuthServer({ databaseUrl: db.url });
    await makeClient(authAdminContract, server.url).createUser({
      email: EMAIL,
      name: 'Ada',
      password: PASSWORD,
      emailVerified: true,
    });
    const login = await send(
      '/sign-in/email',
      post({ email: EMAIL, password: PASSWORD }),
      '10.10.0.21',
    );
    expect(login.status).toBe(200);
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  }, SCHEMA_BOOTSTRAP_TIMEOUT_MS);
  afterAll(async () => {
    await server?.stop();
    await db?.drop().catch(() => {});
    pgServer.stop();
  });

  test.each(['/get-session', '/token', '/jwks'])('%s is never refused', async (path) => {
    const count = BLANKET_LIMIT + 20;
    expect(await statusesOf(count, () => send(path, { headers: { cookie } }))).toEqual(
      allOk(count),
    );
  });

  test('the fourth /sign-in/email within ten seconds is refused', async () => {
    const statuses = await statusesOf(4, () =>
      send('/sign-in/email', post({ email: 'nobody@example.com', password: 'a-wrong-guess' })),
    );
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  test('/verify-password keeps the blanket limit', async () => {
    const statuses = await statusesOf(BLANKET_LIMIT + 1, () =>
      send('/verify-password', post({ password: 'a-wrong-guess' })),
    );
    expect(statuses).toEqual([...Array.from({ length: BLANKET_LIMIT }, () => 401), 429]);
  });

  // Last, because it ends the session the other tests read.
  test('/sign-out is never refused', async () => {
    const count = BLANKET_LIMIT + 20;
    expect(
      await statusesOf(count, () => send('/sign-out', { method: 'POST', headers: { cookie } })),
    ).toEqual(allOk(count));
  });
});
