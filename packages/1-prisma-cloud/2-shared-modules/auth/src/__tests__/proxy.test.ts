import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { rawHttpContract } from '@internal/http';
import { HTTP_CONNECTION_KEY } from '@internal/http/connection-key';
import { authProxy } from '../proxy.ts';

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

let upstream: ReturnType<typeof Bun.serve>;
let seen: Seen[] = [];

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const url = new URL(req.url);
      seen.push({
        method: req.method,
        path: url.pathname + url.search,
        headers: Object.fromEntries(req.headers.entries()),
        body: await req.text(),
      });
      if (url.pathname === '/api/auth/redirect') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://app.example/done' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'better-auth.session_token=abc; HttpOnly; Path=/',
        },
      });
    },
  });
});
afterAll(() => {
  upstream.stop(true);
});

const upstreamUrl = () => `http://127.0.0.1:${upstream.port}`;
const proxyTo = async (url: string, serviceKey?: string) =>
  authProxy().connection.hydrate({ url, serviceKey });
const proxy = async (request: Request) => (await proxyTo(upstreamUrl()))(request);

describe("authProxy() and the visitor's address", () => {
  const forwardedHeaders = async (
    serviceKey: string | undefined,
    headers: Record<string, string>,
  ) => {
    seen = [];
    const handler = await proxyTo(upstreamUrl(), serviceKey);
    const res = await handler(new Request('https://app.example/api/auth/session', { headers }));
    expect(res.status).toBe(201);
    return seen[0]?.headers ?? {};
  };

  test("sends the visitor's address with the key, in place of the browser's own copies", async () => {
    const headers = await forwardedHeaders('good-key', {
      'prisma-connecting-ip': '203.0.113.7',
      'x-composer-client-address': '198.51.100.1',
      'x-composer-service-key': 'a-guessed-key',
      authorization: 'Bearer of-the-browser',
    });
    expect(headers['x-composer-client-address']).toBe('203.0.113.7');
    expect(headers['x-composer-service-key']).toBe('good-key');
    expect(headers['authorization']).toBe('Bearer of-the-browser');
    expect(headers).not.toHaveProperty('prisma-connecting-ip');
  });

  test("does not pass on the browser's connection header, which could have our headers removed", async () => {
    const headers = await forwardedHeaders('good-key', {
      'prisma-connecting-ip': '203.0.113.7',
      connection: 'x-composer-client-address, x-composer-service-key',
    });
    expect(headers['connection'] ?? '').not.toContain('x-composer');
    expect(headers['x-composer-service-key']).toBe('good-key');
  });

  test.each([
    ['address', 'good-key', {}],
    ['key', undefined, { 'prisma-connecting-ip': '203.0.113.7' }],
  ])('sends neither header without the %s', async (_, serviceKey, connection) => {
    const headers = await forwardedHeaders(serviceKey, {
      ...connection,
      'x-composer-client-address': '198.51.100.1',
      'x-composer-service-key': 'a-guessed-key',
    } as Record<string, string>);
    expect(headers).not.toHaveProperty('x-composer-client-address');
    expect(headers).not.toHaveProperty('x-composer-service-key');
  });
});

describe('the retired authProxy(api)', () => {
  const untyped = authProxy as unknown as (...args: unknown[]) => unknown;

  test.each([[{ url: 'https://auth.example' }], [undefined]])(
    'called with %p throws an error that shows the lines to change',
    (argument) => {
      const call = () => untyped(argument);
      for (const part of [
        'share each rate limit',
        'deps: { authProxy: authProxy() }',
        'deps: { authProxy: identity.api }',
        'const { authProxy } = service.load();',
      ]) {
        expect(call).toThrow(part);
      }
    },
  );
});

describe('authProxy()', () => {
  test('requires rawHttpContract and asks the deploy for a key', () => {
    const dep = authProxy();
    expect(dep.kind).toBe('dependency');
    expect(dep.required).toBe(rawHttpContract);
    expect(Object.keys(dep.connection.params)).toEqual(['url', 'serviceKey']);
    expect(dep.connection.params['serviceKey']?.provision?.brand).toBe(HTTP_CONNECTION_KEY);
  });

  test('forwards method, body, and path+search verbatim — no path rewriting', async () => {
    seen = [];
    const res = await proxy(
      new Request('https://app.example/api/auth/sign-in/email?foo=b%20ar', {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: 'app.example' },
        body: JSON.stringify({ email: 'a@b.c' }),
      }),
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true });
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.path).toBe('/api/auth/sign-in/email?foo=b%20ar');
    expect(seen[0]?.body).toBe('{"email":"a@b.c"}');
  });

  test('drops host, keeps other headers, sets x-forwarded-host and x-forwarded-proto', async () => {
    seen = [];
    await proxy(
      new Request('https://app.example/api/auth/session', {
        headers: {
          host: 'app.example',
          cookie: 'better-auth.session_token=abc',
          'x-custom': 'kept',
        },
      }),
    );
    const headers = seen[0]?.headers ?? {};
    // The upstream's own runtime sets host to ITSELF — the incoming host
    // must not leak through as `host`, it rides x-forwarded-host instead.
    expect(headers['host']).toBe(`127.0.0.1:${upstream.port}`);
    expect(headers['x-forwarded-host']).toBe('app.example');
    expect(headers['x-forwarded-proto']).toBe('https');
    expect(headers['cookie']).toBe('better-auth.session_token=abc');
    expect(headers['x-custom']).toBe('kept');
  });

  test('a path that starts with // still goes to the auth service', async () => {
    seen = [];
    const res = await proxy(
      new Request('https://app.example//other.example/steal?a=1', {
        headers: { cookie: 'better-auth.session_token=abc' },
      }),
    );
    expect(res.status).toBe(201);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toEndWith('/other.example/steal?a=1');
  });

  test('passes a redirect through untouched instead of following it', async () => {
    const res = await proxy(new Request('https://app.example/api/auth/redirect'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://app.example/done');
  });

  test('passes set-cookie through', async () => {
    const res = await proxy(new Request('https://app.example/api/auth/session'));
    expect(res.headers.get('set-cookie')).toContain('better-auth.session_token=abc');
  });

  test('an unreachable upstream is a 502 with the pinned body', async () => {
    const res = await (await proxyTo('http://127.0.0.1:1'))(
      new Request('https://app.example/api/auth/session'),
    );
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('auth proxy: upstream unreachable');
  });

  async function logOf502(url: string): Promise<string> {
    const logged: unknown[][] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      const res = await (await proxyTo('http://127.0.0.1:1'))(new Request(url));
      expect(res.status).toBe(502);
    } finally {
      console.error = realError;
    }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toHaveLength(1);
    return String(logged[0]?.[0]);
  }

  test('a 502 logs the action and the error code, and no token from the path or the query', async () => {
    expect(
      await logOf502('https://app.example/api/auth/reset-password/PATHTOKEN?token=QUERYTOKEN'),
    ).toBe(
      'auth proxy: GET /api/auth/reset-password: could not forward the request to the auth service (ConnectionRefused). This is not a wrong password or an expired session.',
    );
  });

  test.each([
    ['/api/auth/reset-password%2FPATHTOKEN', '/api/auth'],
    ['/api/auth', '/api/auth'],
    ['/api/auth/ignore-the-table-and-roll-back', '/api/auth'],
    ['/elsewhere/PATHTOKEN', 'a path outside /api/auth'],
  ])('a 502 for %s names only %s', async (path, logged) => {
    expect(await logOf502(`https://app.example${path}`)).toBe(
      `auth proxy: GET ${logged}: could not forward the request to the auth service (ConnectionRefused). This is not a wrong password or an expired session.`,
    );
  });

  test.each([
    ['its own name', (message: string) => new TypeError(message), 'TypeError'],
    [
      "its cause's code",
      (message: string) =>
        new TypeError(message, {
          cause: Object.assign(new Error(message), { code: 'ECONNREFUSED' }),
        }),
      'ECONNREFUSED',
    ],
  ])('an error whose message holds the URL is logged by %s only', async (_, errorOf, code) => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((target: URL) =>
      Promise.reject(errorOf(`cannot fetch ${target.href}`))) as unknown as typeof fetch);
    try {
      expect(
        await logOf502('https://app.example/api/auth/magic-link/verify?token=QUERYTOKEN'),
      ).toBe(
        `auth proxy: GET /api/auth/magic-link: could not forward the request to the auth service (${code}). This is not a wrong password or an expired session.`,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('authProxy() when the answer is a failure', () => {
  const PREFIX = 'auth proxy: POST /api/auth/sign-in: ';
  const NOT_THE_VISITOR = 'This is not a wrong password or an expired session.';
  const LIMITED =
    'too many requests from one address, or from visitors who share a counter. It was refused before any password or session was checked.';
  const NO_ANSWER = `answered by the platform, which got no answer from the auth service. ${NOT_THE_VISITOR} Look at the auth service's own log.`;

  const limited = (headers: Record<string, string>) => () =>
    new Response('{"message":"Too many requests. Please try again later."}', {
      status: 429,
      headers,
    });
  const edgeText = (status: number, text: string) => () =>
    new Response(text, {
      status,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' },
    });

  async function passOn(answer: () => Response) {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: answer });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const contentOf = async (response: Response) => {
      const headers = new Headers(response.headers);
      headers.delete('date');
      return { status: response.status, headers: [...headers], body: await response.text() };
    };
    const url = `http://127.0.0.1:${server.port}`;
    const init = { method: 'POST', body: 'BODYSECRET', redirect: 'manual' } as const;
    try {
      const handler = await proxyTo(url);
      const proxied = await handler(
        new Request('https://app.example/api/auth/sign-in/PATHTOKEN?token=QUERYTOKEN', init),
      );
      return {
        proxied: await contentOf(proxied),
        direct: await contentOf(await fetch(url, init)),
        warnings: warn.mock.calls.map((args) => args.join(' ')),
        errors: error.mock.calls.map((args) => args.join(' ')),
      };
    } finally {
      warn.mockRestore();
      error.mockRestore();
      server.stop(true);
    }
  }

  test.each([
    [
      '429 with the time to wait',
      limited({ 'X-Retry-After': '7', 'Retry-After': '7' }),
      `429, ${LIMITED} The next one is accepted in 7 s.`,
    ],
    ['429 without the time to wait', limited({}), `429, ${LIMITED}`],
  ])('%s is one warning, and the answer is unchanged', async (_, answer, line) => {
    const { proxied, direct, warnings, errors } = await passOn(answer);
    expect(warnings).toEqual([PREFIX + line]);
    expect(errors).toEqual([]);
    expect(proxied).toEqual(direct);
    expect(proxied.status).toBe(429);
  });

  test.each([
    [
      500,
      () => new Response(null, { status: 500 }),
      `500, the auth service failed. ${NOT_THE_VISITOR} The auth service's own log has the cause.`,
    ],
    [
      501,
      () => new Response(null, { status: 501 }),
      `501, the auth service failed. ${NOT_THE_VISITOR} The auth service's own log has the cause.`,
    ],
    [502, edgeText(502, 'bad gateway\n'), `502, ${NO_ANSWER}`],
    [
      503,
      () =>
        new Response("<!doctype html><title>This app isn't running</title>", {
          status: 503,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      `503, ${NO_ANSWER}`,
    ],
    [504, edgeText(504, 'gateway timeout\n'), `504, ${NO_ANSWER}`],
  ])('%i is one error, and the answer is unchanged', async (status, answer, line) => {
    const { proxied, direct, warnings, errors } = await passOn(answer);
    expect(errors).toEqual([PREFIX + line]);
    expect(warnings).toEqual([]);
    expect(proxied).toEqual(direct);
    expect(proxied.status).toBe(status);
  });

  test.each([200, 302, 401, 403, 404])('%i logs nothing', async (status) => {
    const { proxied, warnings, errors } = await passOn(() => new Response('{}', { status }));
    expect(proxied.status).toBe(status);
    expect([...warnings, ...errors]).toEqual([]);
  });
});
