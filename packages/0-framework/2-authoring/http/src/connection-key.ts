import type { ProvisionNeed } from '@internal/core';
import { provisionNeed } from '@internal/core';
import { checkAcceptedKey } from '@internal/foundation/accepted-keys';
import { brand } from '@internal/foundation/brand';

declare global {
  interface PrismaComposerBrands {
    readonly 'prisma:http/connection-key': unique symbol;
  }
}

// The ambient environment of whatever runtime hosts the bundle. Declared
// structurally so this entry imports no runtime's types.
declare const process: { env: Record<string, string | undefined> };

/** ADR-0031's need brand for a key on a raw HTTP connection. The target registers a provisioner under this. */
export const HTTP_CONNECTION_KEY: PrismaComposerBrands['prisma:http/connection-key'] = brand(
  'prisma:http/connection-key',
);

/** Asks the deploy for a key of this connection's own. Only a module that ships both ends can use one: its server decides what the key is worth. */
export const httpConnectionKey = (): ProvisionNeed => provisionNeed(HTTP_CONNECTION_KEY);

/** The reserved variable the target writes a provider's accepted keys to. Absent when no connection to it asks for a key. */
export const HTTP_ACCEPTED_KEYS_ENV = 'COMPOSER_HTTP_ACCEPTED_KEYS';

/** Whether the deploy issued this key to a connection to this service. */
export function isHttpConnectionKey(presented: string): boolean {
  return checkAcceptedKey(presented, process.env[HTTP_ACCEPTED_KEYS_ENV]) === 'accepted';
}
