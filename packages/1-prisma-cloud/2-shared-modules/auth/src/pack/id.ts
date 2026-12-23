/**
 * The extension pack id — also the contract-space id and the on-disk
 * `migrations/<id>/` directory name. In its own file so `./runtime.ts` can
 * read it without the pack's contract, which `./constants.ts` imports.
 */
export const AUTH_PACK_ID = 'auth';
