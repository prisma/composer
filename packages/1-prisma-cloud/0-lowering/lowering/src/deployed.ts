import type { DeployedEntity } from '@internal/core/deploy';
import * as Effect from 'effect/Effect';
import type { ApplicationTopologyNodeBody } from './builds/application-topology.ts';
import { type ManagementApiClient, ManagementClient, withComposerIdentity } from './client.ts';
import { resolveContainer } from './container.ts';
import { ENTITY_KINDS } from './entity-kinds.ts';
import { call, callOptional } from './http.ts';
import { collectPages } from './pagination.ts';
import { RESOURCE_ROW_KINDS, ROUTING_URL_NODE_TYPES } from './resource-rows.ts';
import {
  type RoutingUrlCondition,
  type RoutingUrlRecord,
  type RoutingUrlStatus,
  routingUrlEntity,
} from './routing-url-details.ts';

export interface ReadDeployedInput {
  readonly workspaceId: string;
  readonly appName: string;
  /** The environment to read. */
  readonly environment: string;
}

export interface DeployedRow {
  readonly id: string;
  readonly logicalId: string | null;
}

export interface DeployedServiceRow extends DeployedRow {
  readonly appEndpointDomain: string;
}

/** A RoutingUrl on the Branch: a hostname a public URL serves. */
export interface DeployedRoutingUrlRow extends DeployedRow {
  readonly hostname: string;
  readonly status: RoutingUrlStatus;
  readonly firstUnmetCondition: RoutingUrlCondition;
  readonly setupUrl: string | null;
  /** The DNS records still to publish. */
  readonly records: readonly RoutingUrlRecord[];
}

/** What one environment has on Prisma Cloud: its application topology and the platform rows on its Branch. With no topology (none written, or no nodes) every list is empty. */
export interface DeployedEnvironment {
  readonly projectId: string;
  readonly branchId: string;
  readonly nodes: readonly Pick<
    ApplicationTopologyNodeBody,
    'logicalId' | 'parentLogicalId' | 'kind' | 'type'
  >[];
  readonly services: readonly DeployedServiceRow[];
  readonly databases: readonly DeployedRow[];
  readonly buckets: readonly DeployedRow[];
  /** Empty when the topology has no node that deploys to a RoutingUrl. */
  readonly routingUrls: readonly DeployedRoutingUrlRow[];
  /** Why the Branch's RoutingUrls could not be read; the rest of the environment was. */
  readonly routingUrlsFailure?: string;
}

const program = (input: ReadDeployedInput) =>
  Effect.gen(function* () {
    const container = yield* resolveContainer({
      workspaceId: input.workspaceId,
      appName: input.appName,
      ensure: false,
      environment: input.environment,
    });
    const { projectId } = container;
    const branchId = container.branchId ?? container.defaultBranchId;
    if (branchId === undefined) {
      return yield* Effect.die(new Error(`project ${projectId} resolved no Branch`));
    }
    const client = yield* ManagementClient;

    const topology = yield* callOptional(() =>
      client.GET('/v1/projects/{projectId}/branches/{branchId}/application-topology', {
        params: { path: { projectId, branchId } },
      }),
    );
    if (topology === undefined || topology.data.nodes.length === 0) {
      const empty: DeployedEnvironment = {
        projectId,
        branchId,
        nodes: [],
        services: [],
        databases: [],
        buckets: [],
        routingUrls: [],
      };
      return empty;
    }

    const query = (cursor: string | undefined) =>
      cursor === undefined ? { projectId, branchId } : { projectId, branchId, cursor };
    const services = yield* collectPages(`services of branch ${branchId}`, (cursor) =>
      call(() => client.GET('/v1/services', { params: { query: query(cursor) } })),
    );
    const databases = yield* collectPages(`databases of branch ${branchId}`, (cursor) =>
      call(() => client.GET('/v1/databases', { params: { query: query(cursor) } })),
    );
    const buckets = yield* collectPages(`buckets of branch ${branchId}`, (cursor) =>
      call(() => client.GET('/v1/buckets', { params: { query: query(cursor) } })),
    );

    const routingUrls: { readonly rows: DeployedRoutingUrlRow[]; readonly failure?: string } =
      topology.data.nodes.some(({ type }) => type !== undefined && ROUTING_URL_NODE_TYPES.has(type))
        ? yield* call(() =>
            client.GET('/v1/projects/{projectId}/branches/{branchId}/urls', {
              params: { path: { projectId, branchId } },
            }),
          ).pipe(
            Effect.map(({ data }) => ({
              rows: data.map(
                ({ id, logicalId, hostname, status, firstUnmetCondition, setupUrl, records }) => ({
                  id,
                  logicalId,
                  hostname,
                  status,
                  firstUnmetCondition,
                  setupUrl,
                  records: records.map(({ type, name, value }) => ({ type, name, value })),
                }),
              ),
            })),
            Effect.catchTag('PrismaApiError', (error) =>
              Effect.succeed({ rows: [], failure: error.message }),
            ),
          )
        : { rows: [] };

    const deployed: DeployedEnvironment = {
      projectId,
      branchId,
      nodes: topology.data.nodes.map(({ logicalId, parentLogicalId, kind, type }) => ({
        logicalId,
        parentLogicalId,
        kind,
        ...(type === undefined ? {} : { type }),
      })),
      services: services.map(({ id, logicalId, appEndpointDomain }) => ({
        id,
        logicalId,
        appEndpointDomain,
      })),
      databases: databases.map(({ id, logicalId }) => ({ id, logicalId })),
      buckets: buckets.map(({ id, logicalId }) => ({ id, logicalId })),
      routingUrls: routingUrls.rows,
      ...(routingUrls.failure === undefined ? {} : { routingUrlsFailure: routingUrls.failure }),
    };
    return deployed;
  });

/**
 * Reads what an environment has deployed: its Project and Branch by the same
 * find-only lookup `destroy` uses, the application topology the last deploy
 * wrote, and the Branch's services, databases, buckets and RoutingUrls. `undefined` when
 * there is no Project or no Branch. Rejects on any other Management API
 * failure.
 */
export async function readDeployedEnvironment(
  client: ManagementApiClient,
  input: ReadDeployedInput,
): Promise<DeployedEnvironment | undefined> {
  return Effect.runPromise(
    program(input).pipe(
      Effect.catchTag('ContainerNotFoundError', () => Effect.succeed(undefined)),
      Effect.catchTag('DefaultBranchUnderAnotherNameError', (error) =>
        Effect.fail(new Error(error.message)),
      ),
      Effect.catchTag('PrismaApiError', (error) =>
        Effect.fail(new Error(`Prisma Management API error: ${error.message}.`)),
      ),
      Effect.provideService(ManagementClient, withComposerIdentity(client)),
    ),
  );
}

type TopologyNode = DeployedEnvironment['nodes'][number];

function rowEntity(
  kind: string,
  rows: readonly DeployedRow[],
  logicalId: string,
): DeployedEntity[] {
  const row = rows.find((candidate) => candidate.logicalId === logicalId);
  return row === undefined ? [] : [{ kind, id: row.id }];
}

/**
 * The platform resources a topology node has on the environment's Branch now, found by its
 * `logicalId`, as deployment entities. The root's is the Project. They can differ from what the
 * last deploy reported: a resource deleted by hand is missing. A public URL's is its RoutingUrl,
 * the same entity a deploy reports; one served at its service's `prisma.build` hostname has none.
 */
export function platformEntities(
  deployed: DeployedEnvironment,
  node: TopologyNode,
): DeployedEntity[] {
  if (node.parentLogicalId === null)
    return [{ kind: ENTITY_KINDS.project, id: deployed.projectId }];
  if (node.kind === 'service') {
    const row = deployed.services.find((service) => service.logicalId === node.logicalId);
    return row === undefined
      ? []
      : [{ kind: ENTITY_KINDS.computeService, id: row.id, url: row.appEndpointDomain }];
  }
  if (node.kind !== 'resource' || node.type === undefined) return [];
  if (ROUTING_URL_NODE_TYPES.has(node.type)) {
    const row = deployed.routingUrls.find((url) => url.logicalId === node.logicalId);
    return row === undefined ? [] : [routingUrlEntity(row)];
  }
  switch (RESOURCE_ROW_KINDS.get(node.type)) {
    case 'database':
      return rowEntity(ENTITY_KINDS.postgresDatabase, deployed.databases, node.logicalId);
    case 'bucket':
      return rowEntity(ENTITY_KINDS.bucket, deployed.buckets, node.logicalId);
    default:
      return [];
  }
}
