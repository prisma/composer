/**
 * The pack's identity constants. Import-light on purpose: the runtime side
 * reads these without loading the pack's migrations into an app bundle.
 */
import contractJson from './contract.json' with { type: 'json' };

export { AUTH_PACK_ID } from './id.ts';

/** The Postgres schema the Better Auth tables live in (PSL namespace → PG schema). */
export const AUTH_SCHEMA = 'auth';

/** The emitted contract's head storage hash — what `authDb()`'s pack requirement pins. */
export const AUTH_PACK_HEAD_HASH: string = contractJson.storage.storageHash;
