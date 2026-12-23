import type { SqlRuntimeExtensionDescriptor } from '@prisma/orm-postgres/family-runtime';
import packageJson from '../../package.json' with { type: 'json' };
import { AUTH_PACK_ID } from '../pack/id.ts';

/** The runtime part of the `auth` pack. Pass it to `db.clientWith({ extensions: [authRuntime] })` when your own tables share the auth database. */
export const authRuntime: SqlRuntimeExtensionDescriptor<'postgres'> = {
  kind: 'extension',
  id: AUTH_PACK_ID,
  familyId: 'sql',
  targetId: 'postgres',
  version: packageJson.version,
  codecs: () => [],
  create: () => ({ familyId: 'sql', targetId: 'postgres' }),
};

export default authRuntime;
