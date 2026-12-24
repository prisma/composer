/**
 * The reserved provider param for keys on raw HTTP connections, the
 * counterpart of `service-keys.ts` for rpc. A set of its own, so such a key
 * opens no rpc method and an rpc key is worth nothing here.
 *
 * This module is reachable from the RUNTIME/authoring side: it must never
 * import `@internal/lowering` or `effect`.
 */
import { HTTP_CONNECTION_KEY } from '@internal/http/connection-key';
import { type } from 'arktype';
import type { ProviderParamEntry } from './serializer.ts';

export const HTTP_ACCEPTED_KEYS_PARAM: ProviderParamEntry = {
  name: 'HTTP_ACCEPTED_KEYS',
  schema: type('string[]'),
  brand: HTTP_CONNECTION_KEY,
};
