import { afterEach, describe, expect, test } from 'bun:test';
import { RPC_ACCEPTED_KEYS_ENV } from '@internal/service-rpc';
import { authFetchHandler } from '../execution/auth-fetch.ts';

describe('authFetchHandler()', () => {
  afterEach(() => {
    delete process.env[RPC_ACCEPTED_KEYS_ENV];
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

  const FROM_PROXY = {
    'x-composer-client-address': '203.0.113.7',
    'x-composer-service-key': 'good-key',
  };

  test('passes on a proven address, and the rest of the request, without the key', async () => {
    process.env[RPC_ACCEPTED_KEYS_ENV] = '["good-key"]';
    const { method, body, headers } = await seenByBetterAuth(FROM_PROXY);
    expect(headers['x-composer-client-address']).toBe('203.0.113.7');
    expect(headers).not.toHaveProperty('x-composer-service-key');
    expect(headers['authorization']).toBe('Bearer of-the-browser');
    expect({ method, body }).toEqual({ method: 'POST', body: 'the body' });
  });

  test.each([
    ['another key', '["other-key"]'],
    ['an empty set', '[]'],
    ['an unreadable set', 'not-json{'],
    ['no set', undefined],
  ])('removes the address and the key when the deploy provisioned %s', async (_, acceptedKeys) => {
    if (acceptedKeys !== undefined) process.env[RPC_ACCEPTED_KEYS_ENV] = acceptedKeys;
    const { headers } = await seenByBetterAuth(FROM_PROXY);
    expect(headers).not.toHaveProperty('x-composer-client-address');
    expect(headers).not.toHaveProperty('x-composer-service-key');
  });

  test('removes an address that came without a key', async () => {
    process.env[RPC_ACCEPTED_KEYS_ENV] = '["good-key"]';
    const { headers } = await seenByBetterAuth({ 'x-composer-client-address': '203.0.113.7' });
    expect(headers).not.toHaveProperty('x-composer-client-address');
  });
});
