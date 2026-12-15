/**
 * Checks `deploy list --json` output against what the platform holds for the
 * environment: one entry per topology node, in topology order, with the kind its
 * topology node implies; the root's entity is the Project; each service, database
 * and bucket has one entity, the row with its `logicalId`; and a service's URL is
 * its App row's endpoint, over https. Pure, so it is unit-tested;
 * `e2e-verify-deploy-list.ts` feeds it.
 */

import {
  type PlatformRow,
  type RowKind,
  rowKindOf,
  type TopologyNode,
} from './platform-identity.ts';

export interface ListedEntity {
  readonly kind: string;
  readonly id: string;
  readonly url?: string;
}

export interface ListedNode {
  readonly address: string;
  readonly kind: string;
  readonly entities: readonly ListedEntity[];
}

export interface ListedPlatform {
  readonly projectId: string;
  readonly branchId: string;
  readonly nodes: readonly (TopologyNode & { readonly parentLogicalId: string | null })[];
  readonly rows: readonly PlatformRow[];
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  const record: Record<string, unknown> = { ...value };
  return record[key];
}

const isListedEntity = (value: unknown): value is ListedEntity =>
  typeof field(value, 'kind') === 'string' &&
  typeof field(value, 'id') === 'string' &&
  ['string', 'undefined'].includes(typeof field(value, 'url'));

const isListedNode = (value: unknown): value is ListedNode => {
  const entities = field(value, 'entities');
  return (
    typeof field(value, 'address') === 'string' &&
    typeof field(value, 'kind') === 'string' &&
    Array.isArray(entities) &&
    entities.every(isListedEntity)
  );
};

/** The nodes in what `--json` prints last: the envelope, or a stream's `result` event holding it. */
export function parseListed(output: unknown): ListedNode[] {
  const envelope = field(output, 'kind') === 'result' ? field(output, 'envelope') : output;
  const nodes = field(field(envelope, 'result'), 'nodes');
  if (!Array.isArray(nodes) || !nodes.every(isListedNode)) {
    throw new Error(`deploy list --json printed no list of nodes: ${JSON.stringify(output)}`);
  }
  return nodes;
}

type ListedTopologyNode = ListedPlatform['nodes'][number];

/** The kind `deploy list` should show for a topology node. */
export function expectedKind(node: ListedTopologyNode): string {
  if (node.kind !== 'resource') return node.kind;
  return rowKindOf(node) ?? node.type ?? 'resource';
}

const ENTITY_KINDS: Record<RowKind, string> = {
  app: 'compute-service',
  database: 'postgres-database',
  bucket: 'bucket',
};

/** The entities `deploy list` should show for a topology node. */
function expectedEntities(node: ListedTopologyNode, platform: ListedPlatform): ListedEntity[] {
  if (node.parentLogicalId === null) return [{ kind: 'project', id: platform.projectId }];
  const rowKind = rowKindOf(node);
  const row = platform.rows.find(
    (candidate) =>
      candidate.branchId === platform.branchId &&
      candidate.kind === rowKind &&
      candidate.logicalId === node.logicalId,
  );
  if (rowKind === undefined || row === undefined) return [];
  return [
    {
      kind: ENTITY_KINDS[rowKind],
      id: row.id,
      ...(rowKind === 'app' && row.appEndpointDomain !== undefined
        ? { url: row.appEndpointDomain }
        : {}),
    },
  ];
}

const entityText = (entity: ListedEntity): string =>
  [entity.kind, entity.id, ...(entity.url === undefined ? [] : [entity.url])].join(' ');

const entitiesText = (entities: readonly ListedEntity[]): string =>
  entities.length === 0 ? 'nothing' : entities.map(entityText).join(', ');

/** Every way the listing disagrees with the platform; empty when it agrees. */
export function deployListMismatches(
  listed: readonly ListedNode[],
  platform: ListedPlatform,
): string[] {
  const problems: string[] = [];
  const addresses = listed.map((entry) => entry.address);
  const logicalIds = platform.nodes.map((node) => node.logicalId);
  if (addresses.join('\n') !== logicalIds.join('\n')) {
    problems.push(
      `lists [${addresses.join(', ')}], but the topology has [${logicalIds.join(', ')}]`,
    );
  }

  for (const node of platform.nodes) {
    const entry = listed.find((candidate) => candidate.address === node.logicalId);
    if (entry === undefined) continue;
    const kind = expectedKind(node);
    if (entry.kind !== kind) {
      problems.push(
        `${entry.address} lists kind ${entry.kind}, but its topology node is a ${kind}`,
      );
    }
    const expected = expectedEntities(node, platform);
    if (entitiesText(entry.entities) !== entitiesText(expected)) {
      problems.push(
        `${entry.address} lists ${entitiesText(entry.entities)}, but the platform has ${entitiesText(expected)}`,
      );
    }
    for (const entity of entry.entities) {
      if (entity.url !== undefined && !entity.url.startsWith('https://')) {
        problems.push(`${entry.address} lists URL ${entity.url}, which is not https`);
      }
    }
  }
  return problems;
}
