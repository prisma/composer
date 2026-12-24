/**
 * `authProxy()` — the dependency that forwards the public auth surface:
 * the consumer app proxies `/api/auth/*` to the auth service so
 * browsers get first-party httpOnly cookies on the app's own origin, and
 * redirect flows (magic-link verify → callbackURL) land back on it.
 */

import type { DependencyEnd } from '@internal/core';
import { dependency, string } from '@internal/core';
import { rawHttpContract } from '@internal/http';
import { httpConnectionKey } from '@internal/http/connection-key';
import { AUTH_ACTIONS } from './auth-actions.ts';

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

// Only the name of an action that exists: the rest of a path can hold a token, or words that a visitor wrote for whoever reads the log.
function loggablePath(pathname: string): string {
  if (!/^\/api\/auth(\/|$)/.test(pathname)) return 'a path outside /api/auth';
  const action = pathname.split('/')[3] ?? '';
  return AUTH_ACTIONS.has(action) ? `/api/auth/${action}` : '/api/auth';
}

const NOT_THE_VISITOR = 'This is not a wrong password or an expired session.';

// Explained by status: the platform answers `text/plain` too, so the content type doesn't tell who answered.
function logFailure(call: string, { status, headers }: Response): void {
  if (status === 429) {
    const wait = headers.get('x-retry-after');
    const retry = wait === null ? '' : ` The next one is accepted in ${wait} s.`;
    console.warn(
      `auth proxy: ${call}: 429, too many requests from one address, or from visitors who share a counter. It was refused before any password or session was checked.${retry}`,
    );
  } else if (status === 502 || status === 503 || status === 504) {
    console.error(
      `auth proxy: ${call}: ${status}, answered by the platform, which got no answer from the auth service. ${NOT_THE_VISITOR} Look at the auth service's own log.`,
    );
  } else if (status >= 500) {
    console.error(
      `auth proxy: ${call}: ${status}, the auth service failed. ${NOT_THE_VISITOR} The auth service's own log has the cause.`,
    );
  }
}

type Forward = (request: Request) => Promise<Response>;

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

    const call = `${request.method} ${loggablePath(incoming.pathname)}`;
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
      logFailure(call, upstream);
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: upstream.headers,
      });
    } catch (error) {
      console.error(
        `auth proxy: ${call}: could not forward the request to the auth service (${codeOf(error)}). ${NOT_THE_VISITOR}`,
      );
      return new Response('auth proxy: upstream unreachable', { status: 502 });
    }
  };
}

function calledWithArgument(): Error {
  return new Error(
    [
      'authProxy() no longer takes an argument. authProxy(api) made all visitors share each rate limit, so one of them could keep everybody else from signing in. Declare authProxy() as a dependency, wire it, and use what load() returns as the handler:',
      '  service.ts: deps: { authProxy: authProxy() }',
      '  module.ts:  deps: { authProxy: identity.api }',
      '  server.ts:  const { authProxy } = service.load();',
      'Remove the rawHttp() dependency if only authProxy(api) used it.',
    ].join('\n'),
  );
}

/**
 * A dependency on the auth module's `api` port that hydrates to the handler
 * for `/api/auth/*`. Each visitor's requests count against rate limits of
 * their own. The path is not rewritten, so the route must begin with
 * `/api/auth`.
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
        serviceKey: string({ optional: true, provision: httpConnectionKey() }),
      },
      hydrate: ({ url, serviceKey }): Forward => forwardTo(url, serviceKey),
    },
    required: rawHttpContract,
  });
}
