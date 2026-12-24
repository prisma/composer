/**
 * Dev emulator bring-up (local-dev spec § 5, ADR-0041 D4): ensures the
 * machine-scoped daemons this topology's node kinds need. Compute is always
 * ensured — every app has services; buckets only when the graph uses the
 * `s3` resource kind; postgres only when the graph uses the `raw-postgres` or
 * `postgres` resource kind (REVISED — Postgres is a first-class daemon
 * since the programmatic `@prisma/dev` adoption, operator review of #162).
 *
 * Once the daemons are up, every node's instance is ensured through the
 * environment's record in graph order: services, databases and buckets.
 * Other apps and environments run from the directory are left running. A fresh start thus
 * numbers ports dependencies first, which Alchemy's concurrent applies would
 * otherwise do in arrival order, and a recorded database stopped by the last
 * session is started before converge, which on a warm start may never call
 * the Database provider at all.
 *
 * Idempotent: `ensureDaemon` itself adopts an already-healthy daemon, so
 * repeated `prisma dev` sessions are cheap.
 *
 * Entry resolution (spec § 2's publish note): `ensureDaemon` does not
 * resolve its own daemon program — it takes the resolved `entry` path from
 * its caller. This extension resolves against the PUBLIC
 * `@prisma/composer-prisma-cloud/local-target/*-main` subpaths (not the
 * private `@internal/dev-emulators` ones), so a published install's `dev`
 * command finds its daemon programs in its own dependency tree. Resolution
 * itself is delegated to `@internal/local-target` (this extension's own
 * source stays free of `node:`/`bun:` imports — invariant 5).
 */
import type { LocalTargetEmulatorsInput } from '@internal/core/config';
import { ensureDaemon } from '@internal/dev-emulators';
import {
  type AppNode,
  appScopeOf,
  ensureAppInstances,
  recordSetAsideDataAnnounced,
  stopAppInstances,
} from '@internal/local-target';
import { RESOURCE_ROW_KINDS } from '@internal/lowering/deployed';
import { PRISMA_CLOUD_EXTENSION_ID } from '../container.ts';
import { resourceId } from '../resource-ids.ts';
import { daemonEntry } from './daemon-entry.ts';

/**
 * This extension's nodes that run on an emulator, in `graph.nodes` order —
 * dependencies first, ties in declaration order — keyed by their main
 * resource's ID, the key the local providers look each one up by.
 */
function appNodes(input: LocalTargetEmulatorsInput): AppNode[] {
  return input.graph.nodes.flatMap((n): AppNode[] => {
    if (n.node.kind === 'service' && n.node.extension === PRISMA_CLOUD_EXTENSION_ID) {
      return [{ address: resourceId(n.id), kind: 'service' }];
    }
    const rowKind = n.node.kind === 'resource' ? RESOURCE_ROW_KINDS.get(n.node.type) : undefined;
    if (rowKind !== undefined) return [{ address: resourceId(n.id), kind: rowKind }];
    return [];
  });
}

export async function runDevEmulators(input: LocalTargetEmulatorsInput): Promise<void> {
  const nodes = appNodes(input);
  const { url: computeUrl } = await ensureDaemon('compute', daemonEntry('compute'));
  console.log(`[dev] compute emulator ready at ${computeUrl}`);
  if (nodes.some((node) => node.kind === 'bucket')) {
    const { url: bucketsUrl } = await ensureDaemon('buckets', daemonEntry('buckets'));
    console.log(`[dev] buckets emulator ready at ${bucketsUrl}`);
  }
  if (nodes.some((node) => node.kind === 'database')) {
    const { url: postgresUrl } = await ensureDaemon('postgres', daemonEntry('postgres'));
    console.log(`[dev] postgres emulator ready at ${postgresUrl}`);
  }

  const scope = appScopeOf(input);
  const { portChanges, databasesStartedEmpty } = await ensureAppInstances(scope, nodes).catch(
    async (error: unknown) => {
      // `dev` fails here without a session to end, so stop the app's whole
      // recorded set, as Ctrl-C would, then report the failure. One environment
      // of an app runs one `dev` session at a time.
      await stopAppInstances(scope).catch(() => undefined);
      throw error;
    },
  );
  for (const { kind, address, previous: before, given } of portChanges) {
    console.log(
      `[dev] ${kind} "${address}" now uses port ${String(given)}: its previous port ${String(before)} is in use`,
    );
  }
  for (const { address, data } of databasesStartedEmpty) {
    for (const { path, postgresVersion } of data) {
      console.log(
        `[dev] the local database "${address}" starts empty: the local Postgres has a new version, which can't read data from PostgreSQL ${postgresVersion}. Add your local data again if you need it. The old data is in ${path}`,
      );
    }
  }
  if (databasesStartedEmpty.length > 0) {
    // The app is up, so failing to save this only prints the lines again next time.
    await recordSetAsideDataAnnounced(scope, databasesStartedEmpty).catch((error: unknown) => {
      console.warn(
        `[dev] could not save that you were told about the old data, so the next start says it again: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
}
