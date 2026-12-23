/**
 * `authProxy()` — the mount-anywhere forwarder for the public auth surface:
 * the consumer app proxies `/api/auth/*` to the auth service so
 * browsers get first-party httpOnly cookies on the app's own origin, and
 * redirect flows (magic-link verify → callbackURL) land back on it.
 */

/** What the proxy needs of the auth service's `api` port, wired as `rawHttp()` — just the origin. */
export interface AuthProxyTarget {
  readonly url: string;
}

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

/**
 * Forwards method, body (streamed, not buffered), and all request headers
 * except `host`; sets `x-forwarded-host`/`x-forwarded-proto` from the
 * incoming request. The target is the auth service's URL with the incoming
 * path and query — NO path rewriting: mount it so the incoming pathname already begins
 * `/api/auth` (Better Auth's basePath). The upstream response passes
 * through as-is (status, headers including set-cookie, body streamed);
 * `redirect: 'manual'` so 302s reach the browser. No retry, no timeout
 * beyond the platform's; a fetch failure surfaces as a 502 and is logged
 * without the URL, which can hold tokens.
 */
export function authProxy(api: AuthProxyTarget): (request: Request) => Promise<Response> {
  return async (request) => {
    const incoming = new URL(request.url);
    // Set on the service's URL, not resolved against it: a path like `//other.example` would change the host.
    const target = new URL(api.url);
    target.pathname = incoming.pathname;
    target.search = incoming.search;

    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.set('x-forwarded-host', request.headers.get('host') ?? incoming.host);
    headers.set('x-forwarded-proto', incoming.protocol.replace(':', ''));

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
