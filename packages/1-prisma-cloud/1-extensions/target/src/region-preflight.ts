import type { Graph } from '@internal/core';
import { composerClientOf, type ManagementApiClient, readProjectRegions } from '@internal/lowering';
import * as Effect from 'effect/Effect';
import { prismaCloudContainerOf } from './container.ts';
import { managementClient, type PrismaCloudPreflightInput } from './preflight.ts';

const FALLBACK_REGION = 'us-east-1';

const databaseAddresses = (graph: Graph): readonly string[] =>
  graph.nodes
    .filter(
      ({ node }) =>
        node.kind === 'resource' && (node.type === 'postgres' || node.type === 'raw-postgres'),
    )
    .map(({ id }) => id);

/** The logical ID that some earlier versions gave: `db` for `shop.db`. */
const withoutAppName = (address: string): string => address.slice(address.indexOf('.') + 1);

const regionUnclearError = (
  database: string,
  elsewhere: { readonly kind: string; readonly name: string; readonly region: string | undefined },
): Error =>
  new Error(
    'Deploy failed before any resource was created, changed or deleted. ' +
      `The project has no region, and its ${elsewhere.kind} "${elsewhere.name}" is in ` +
      `${elsewhere.region === undefined ? 'an unknown region' : `the region ${elsewhere.region}`}, ` +
      `so Composer can't tell where to create the database "${database}". A database can't move later. ` +
      'Name the region that new databases and services belong in, then deploy again: set PRISMA_REGION where you deploy, or prismaCloud({ region }) under extensions in prisma.config.ts.',
  );

/**
 * Stops a deploy that names no region when it would create a database in a project that has none
 * either, but already has something outside the region Composer would choose. Checked before the
 * apply: a service created beside the refused database could not move to the right region later.
 */
export async function runRegionPreflight(
  input: PrismaCloudPreflightInput,
  deps?: { readonly client?: ManagementApiClient },
): Promise<void> {
  const addresses = databaseAddresses(input.graph);
  if (addresses.length === 0) return;
  const { projectId, branchId, defaultBranchId } = prismaCloudContainerOf(input.container);
  const client = composerClientOf(input.credentials) ?? deps?.client ?? (await managementClient());

  const { defaultRegion, databases, services } = await Effect.runPromise(
    readProjectRegions(client, projectId),
  );
  if (defaultRegion !== null) return;
  if (databases.some((database) => database.isDefault)) return;
  const onBranch = databases.filter(
    (database) => database.branchId === (branchId ?? defaultBranchId),
  );
  // One without a logical ID can be any of the app's databases.
  if (onBranch.some((database) => database.logicalId === null)) return;
  const deployed = new Set(onBranch.map((database) => database.logicalId));
  const created = addresses.find(
    (address) => !deployed.has(address) && !deployed.has(withoutAppName(address)),
  );
  if (created === undefined) return;

  const elsewhere = [
    ...databases.map((row) => ({ kind: 'database', name: row.name, region: row.region?.id })),
    ...services.map((row) => ({ kind: 'service', name: row.name, region: row.region?.id })),
  ].find(({ region }) => region !== FALLBACK_REGION);
  if (elsewhere !== undefined) throw regionUnclearError(created, elsewhere);
}
