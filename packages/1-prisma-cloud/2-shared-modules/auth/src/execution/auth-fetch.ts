import { composeServiceFetch } from '@internal/service-rpc/compose-fetch';
import { checkServiceKey } from '@internal/service-rpc/service-key';
import { CLIENT_ADDRESS_HEADER, SERVICE_KEY_HEADER } from '../proxy.ts';

type FetchHandler = (request: Request) => Promise<Response>;

/** Keeps the visitor's address only when it came with a key issued to one of this service's callers. Better Auth never sees the key. */
function withProvenAddress(request: Request): Request {
  const headers = new Headers(request.headers);
  const key = headers.get(SERVICE_KEY_HEADER) ?? '';
  headers.delete(SERVICE_KEY_HEADER);
  if (checkServiceKey(key) !== 'accepted') headers.delete(CLIENT_ADDRESS_HEADER);
  return new Request(request, { headers });
}

/** The auth service's whole fetch surface: the deployed entrypoint and `startLocalAuthServer` both serve it. */
export function authFetchHandler(parts: {
  readonly rpcHandler: FetchHandler;
  /** Better Auth's own handler. */
  readonly authHandler: FetchHandler;
}): FetchHandler {
  return composeServiceFetch({
    rpcHandler: parts.rpcHandler,
    publicHandler: {
      pathPrefix: '/api/auth',
      handler: (request) => parts.authHandler(withProvenAddress(request)),
    },
  });
}
