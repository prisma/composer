/**
 * `authProxy()` — the dependency that forwards the public auth surface:
 * the consumer app proxies `/api/auth/*` to the auth service so
 * browsers get first-party httpOnly cookies on the app's own origin, and
 * redirect flows (magic-link verify → callbackURL) land back on it.
 */

import type { DependencyEnd } from '@internal/core';
import { dependency, string } from '@internal/core';
import { CliStructuredError } from '@internal/foundation/errors';
import { rawHttpContract } from '@internal/http';
import { perBindingToken } from '@internal/service-rpc';

/** Our own headers from the proxy to the auth service. A name that starts with `Prisma-` would be deleted by the platform's edge. */
export const CLIENT_ADDRESS_HEADER = 'x-composer-client-address';
export const SERVICE_KEY_HEADER = 'x-composer-service-key';

/** The address of whoever connected. The platform's edge sets it on every request, so no caller can choose it. */
export const CONNECTING_IP_HEADER = 'prisma-connecting-ip';

// The error's code or name. Its message can hold the full URL, and with it a token.
function codeOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  for (const candidate of [error, error.cause]) {
    if (candidate instanceof Error && 'code' in candidate && typeof candidate.code === 'string') {
      return candidate.code;
    }
  }
  return error.name;
}

// Only a first segment that looks like an action name: the rest of a path can hold a token.
function loggablePath(pathname: string): string {
  if (!/^\/api\/auth(\/|$)/.test(pathname)) return 'a path outside /api/auth';
  const action = /^\/api\/auth\/([a-z-]+)(\/|$)/.exec(pathname)?.[1];
  return action === undefined ? '/api/auth' : `/api/auth/${action}`;
}

type Forward = (request: Request) => Promise<Response>;

/**
 * Forwards method, body (streamed, not buffered), and all request headers
 * except `host`; sets `x-forwarded-host`/`x-forwarded-proto` from the
 * incoming request. The target is the auth service's URL with the incoming
 * path and query — NO path rewriting: mount it so the incoming pathname already begins
 * `/api/auth` (Better Auth's basePath). The upstream response passes
 * through as-is (status, headers including set-cookie, body streamed);
 * `redirect: 'manual'` so 302s reach the browser. No retry, no timeout
 * beyond the platform's; a fetch failure surfaces as a 502 and is logged
 * without the URL, which can hold tokens. With a service key, the visitor's
 * address goes along too; the browser's own copies of our headers never do.
 */
function forwardTo(url: string, serviceKey: string | undefined): Forward {
  return async (request) => {
    const incoming = new URL(request.url);
    // Set on the service's URL, not resolved against it: a path like `//other.example` would change the host.
    const target = new URL(url);
    target.pathname = incoming.pathname;
    target.search = incoming.search;

    const headers = new Headers(request.headers);
    headers.delete('host');
    // Like `host`, it is about the browser's connection to the app, and it can name our headers for removal on the way.
    headers.delete('connection');
    headers.set('x-forwarded-host', request.headers.get('host') ?? incoming.host);
    headers.set('x-forwarded-proto', incoming.protocol.replace(':', ''));
    headers.delete(CLIENT_ADDRESS_HEADER);
    headers.delete(SERVICE_KEY_HEADER);
    // It describes the browser's connection to the app, not this one.
    headers.delete(CONNECTING_IP_HEADER);
    const address = request.headers.get(CONNECTING_IP_HEADER);
    if (serviceKey !== undefined && address !== null) {
      headers.set(CLIENT_ADDRESS_HEADER, address);
      headers.set(SERVICE_KEY_HEADER, serviceKey);
    }

    // GET/HEAD must not carry a body — fetch rejects the combination.
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    try {
      const upstream = await fetch(target, {
        method: request.method,
        headers,
        // A streamed request body needs `duplex: 'half'` under Node/undici
        // (Bun tolerates its absence); set both together so the proxy forwards
        // POST/PUT/PATCH bodies whether it runs on Bun or a Node/Next origin.
        ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
        redirect: 'manual',
      });
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: upstream.headers,
      });
    } catch (error) {
      console.error(
        `auth proxy: ${request.method} ${loggablePath(incoming.pathname)}: could not forward the request to the auth service (${codeOf(error)})`,
      );
      return new Response('auth proxy: upstream unreachable', { status: 502 });
    }
  };
}

function calledWithArgument(): CliStructuredError {
  return new CliStructuredError(
    'COMPOSE.CALL_RETIRED',
    'authProxy() no longer takes an argument.',
    {
      why: 'authProxy(api) made all visitors share each rate limit, so one of them could keep everybody else from signing in. authProxy() is now a dependency, for which the deploy issues a key.',
      fix: [
        'Declare the dependency, wire it, and use what load() returns as the handler:',
        '  service.ts: deps: { authProxy: authProxy() }',
        '  module.ts:  deps: { authProxy: identity.api }',
        '  server.ts:  const { authProxy } = service.load();',
        'Remove the rawHttp() dependency if only authProxy(api) used it.',
      ].join('\n'),
    },
  );
}

/**
 * A dependency on the auth module's `api` port that hydrates to the handler
 * for `/api/auth/*`. Each visitor's requests count against rate limits of
 * their own.
 */
export function authProxy(): DependencyEnd<Forward, typeof rawHttpContract>;
export function authProxy(
  ...args: readonly unknown[]
): DependencyEnd<Forward, typeof rawHttpContract> {
  if (args.length > 0) throw calledWithArgument();
  return dependency({
    type: rawHttpContract.kind,
    connection: {
      params: {
        url: string(),
        serviceKey: string({ optional: true, provision: perBindingToken() }),
      },
      hydrate: ({ url, serviceKey }): Forward => forwardTo(url, serviceKey),
    },
    required: rawHttpContract,
  });
}
