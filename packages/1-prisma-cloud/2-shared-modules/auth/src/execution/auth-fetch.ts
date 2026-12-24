import { composeServiceFetch } from '@internal/service-rpc/compose-fetch';
import { checkServiceKey } from '@internal/service-rpc/service-key';
import { CLIENT_ADDRESS_HEADER, CONNECTING_IP_HEADER, SERVICE_KEY_HEADER } from '../proxy.ts';

type FetchHandler = (request: Request) => Promise<Response>;

/** Tells Better Auth that the visitor connected, when a caller with an accepted key says so. Better Auth never sees our own headers. */
function withProvenAddress(request: Request): Request {
  const headers = new Headers(request.headers);
  const key = headers.get(SERVICE_KEY_HEADER) ?? '';
  const address = headers.get(CLIENT_ADDRESS_HEADER);
  headers.delete(SERVICE_KEY_HEADER);
  headers.delete(CLIENT_ADDRESS_HEADER);
  if (address !== null && checkServiceKey(key) === 'accepted') {
    headers.set(CONNECTING_IP_HEADER, address);
  }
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
