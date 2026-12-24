/**
 * The emulators hook's half of the directory's record: before Alchemy runs,
 * every node of the app gets its emulator instance, one at a time in the
 * order given.
 */
import { bucketDataDir } from './bucket.ts';
import {
  type AppScope,
  ensureBucketInstance,
  ensureDatabaseInstance,
  ensureServiceInstance,
  type NodeKind,
  type PortChange,
  type SetAsideDatabase,
  unannouncedSetAsideData,
} from './emulator-instances.ts';
import { resolvePrismaDevModulePath } from './prisma-dev-module.ts';

export interface AppNode {
  readonly address: string;
  readonly kind: NodeKind;
}

/** What a start changed that the user should be told. */
export interface EnsuredInstances {
  /** The nodes whose re-created instance could not get its remembered port back. */
  readonly portChanges: readonly PortChange[];
  /** The databases that started empty, their data being set aside. */
  readonly setAsideDatabases: readonly SetAsideDatabase[];
}

/**
 * Ensures each node's instance, in the order given: a recorded instance is
 * reused (a stopped database is started), a missing one is created again on
 * its remembered port, and a new node gets a new instance. A new instance
 * gets the smallest free port, so on a fresh start the ports follow this
 * order.
 */
export async function ensureAppInstances(
  scope: AppScope,
  nodes: readonly AppNode[],
): Promise<EnsuredInstances> {
  const portChanges: PortChange[] = [];
  const setAsideDatabases: SetAsideDatabase[] = [];
  for (const { address, kind } of nodes) {
    try {
      const { portChange, setAsideData = [] } = await ensureNodeInstance(scope, address, kind);
      if (portChange) portChanges.push(portChange);
      if (setAsideData.length > 0) setAsideDatabases.push({ address, data: setAsideData });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`ensuring the local instance for ${kind} "${address}" failed: ${reason}`, {
        cause,
      });
    }
  }
  return { portChanges, setAsideDatabases };
}

async function ensureNodeInstance(
  scope: AppScope,
  address: string,
  kind: NodeKind,
): Promise<{
  readonly portChange?: PortChange;
  readonly setAsideData?: SetAsideDatabase['data'];
}> {
  if (kind === 'service') return ensureServiceInstance(scope, address);
  if (kind === 'database') {
    const { instance, ...changes } = await ensureDatabaseInstance(
      scope,
      address,
      resolvePrismaDevModulePath(),
    );
    return { ...changes, setAsideData: await unannouncedSetAsideData(scope, address, instance) };
  }
  await ensureBucketInstance(scope, address, bucketDataDir(scope, address));
  return {};
}
