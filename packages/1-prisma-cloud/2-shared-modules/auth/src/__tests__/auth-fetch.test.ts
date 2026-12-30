import { afterEach, describe, expect, test } from 'bun:test';
import { HTTP_ACCEPTED_KEYS_ENV } from '@internal/http/connection-key';
import { authFetchHandler } from '../execution/auth-fetch.ts';

describe('authFetchHandler()', () => {
  afterEach(() => {
    delete process.env[HTTP_ACCEPTED_KEYS_ENV];
  });

  async function seenByBetterAuth(headers: Record<string, string>) {
    let seen: { method: string; body: string; headers: Record<string, string> } | undefined;
    const handler = authFetchHandler({
      rpcHandler: async () => new Response('rpc'),
      authHandler: async (request) => {
        seen = {
          method: request.method,
          body: await request.text(),
          headers: Object.fromEntries(request.headers.entries()),
        };
        return new Response('ok');
      },
    });
    await handler(
      new Request('http://auth.internal/api/auth/sign-in/email', {
        method: 'POST',
        headers: { authorization: 'Bearer of-the-browser', ...headers },
        body: 'the body',
      }),
    );
    if (seen === undefined) throw new Error('the request never reached Better Auth');
    return seen;
  }

  const APP = '198.51.100.9';
  const VISITOR = '203.0.113.7';
  const FROM_PROXY = {
    'prisma-connecting-ip': APP,
    'x-composer-client-address': VISITOR,
    'x-composer-service-key': 'good-key',
  };
  const expectNoneOfOurs = (headers: Record<string, string>) =>
    expect(Object.keys(headers).filter((name) => name.startsWith('x-composer-'))).toEqual([]);

  test('a proven address replaces the one that connected; the rest of the request stays', async () => {
    process.env[HTTP_ACCEPTED_KEYS_ENV] = '["good-key"]';
    const { method, body, headers } = await seenByBetterAuth(FROM_PROXY);
    expect(headers['prisma-connecting-ip']).toBe(VISITOR);
    expectNoneOfOurs(headers);
    expect(headers['authorization']).toBe('Bearer of-the-browser');
    expect({ method, body }).toEqual({ method: 'POST', body: 'the body' });
  });

  test.each([
    ['another key', '["other-key"]'],
    ['an empty set', '[]'],
    ['an unreadable set', 'not-json{'],
    ['no set', undefined],
  ])('the address that connected stays when the deploy provisioned %s', async (_, acceptedKeys) => {
    if (acceptedKeys !== undefined) process.env[HTTP_ACCEPTED_KEYS_ENV] = acceptedKeys;
    const { headers } = await seenByBetterAuth(FROM_PROXY);
    expect(headers['prisma-connecting-ip']).toBe(APP);
    expectNoneOfOurs(headers);
  });

  test.each([
    ['an address without a key', { 'x-composer-client-address': VISITOR }],
    ['an accepted key without an address', { 'x-composer-service-key': 'good-key' }],
  ])('the address that connected stays with %s', async (_, ours) => {
    process.env[HTTP_ACCEPTED_KEYS_ENV] = '["good-key"]';
    const { headers } = await seenByBetterAuth({
      'prisma-connecting-ip': APP,
      ...ours,
    } as Record<string, string>);
    expect(headers['prisma-connecting-ip']).toBe(APP);
    expectNoneOfOurs(headers);
  });

  test.each<[string, Record<string, string>, string | null]>([
    ['the wait of X-Retry-After', { 'X-Retry-After': '7' }, '7'],
    ['its own value when it has one', { 'X-Retry-After': '7', 'Retry-After': '9' }, '9'],
    ['nothing without X-Retry-After', {}, null],
  ])('Retry-After holds %s; the rest of the answer stays', async (_, headers, retryAfter) => {
    const handler = authFetchHandler({
      rpcHandler: async () => new Response('rpc'),
      authHandler: async () =>
        new Response('refused', {
          status: 429,
          statusText: 'Too Many Requests',
          headers,
        }),
    });
    const answer = await handler(new Request('http://auth.internal/api/auth/sign-in/email'));
    expect(answer.headers.get('retry-after')).toBe(retryAfter);
    expect(answer.headers.get('x-retry-after')).toBe(headers['X-Retry-After'] ?? null);
    expect([answer.status, answer.statusText, await answer.text()]).toEqual([
      429,
      'Too Many Requests',
      'refused',
    ]);
  });

  test('a served 429 gains Retry-After and no other header changes', async () => {
    const betterAuth = async () => {
      const headers = new Headers({ 'X-Retry-After': '7' });
      headers.append('set-cookie', 'a=1');
      headers.append('set-cookie', 'b=2');
      return new Response('{"message":"Too many requests."}', { status: 429, headers });
    };
    const served = async (fetchHandler: (request: Request) => Promise<Response>) => {
      const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: fetchHandler });
      try {
        const { headers } = await fetch(`http://127.0.0.1:${server.port}/api/auth/sign-in/email`);
        return [...headers].filter(([name]) => name !== 'date').sort();
      } finally {
        server.stop(true);
      }
    };
    const handler = authFetchHandler({
      rpcHandler: async () => new Response('rpc'),
      authHandler: betterAuth,
    });
    const before = await served(betterAuth);
    const added: [string, string] = ['retry-after', '7'];
    expect(await served(handler)).toEqual([...before, added].sort());
  });
});
