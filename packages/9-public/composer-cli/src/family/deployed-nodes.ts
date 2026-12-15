import { type DeployedEnvironment, RESOURCE_ROW_KINDS } from '@internal/lowering/deployed';

/** A platform resource a node deployed to, named with the kinds `deploy` reports. */
export interface DeployedEntityRow {
  readonly kind: string;
  readonly id: string;
  readonly url?: string;
}

/** One node of `deploy list`. A node with nothing on the platform, such as a module, has no entities. */
export interface DeployedNode {
  readonly address: string;
  readonly kind: string;
  readonly entities: readonly DeployedEntityRow[];
}

type TopologyNode = DeployedEnvironment['nodes'][number];

function kindOf(node: TopologyNode): string {
  if (node.kind !== 'resource') return node.kind;
  if (node.type === undefined) return 'resource';
  return RESOURCE_ROW_KINDS.get(node.type) ?? node.type;
}

function rowEntity(
  kind: string,
  rows: readonly { id: string; logicalId: string | null }[],
  logicalId: string,
): DeployedEntityRow[] {
  const row = rows.find((candidate) => candidate.logicalId === logicalId);
  return row === undefined ? [] : [{ kind, id: row.id }];
}

function entitiesOf(
  deployed: DeployedEnvironment,
  node: TopologyNode,
  kind: string,
): DeployedEntityRow[] {
  const address = node.logicalId;
  if (node.parentLogicalId === null) return [{ kind: 'project', id: deployed.projectId }];
  switch (kind) {
    case 'service': {
      const row = deployed.services.find((service) => service.logicalId === address);
      return row === undefined
        ? []
        : [{ kind: 'compute-service', id: row.id, url: row.appEndpointDomain }];
    }
    case 'database':
      return rowEntity('postgres-database', deployed.databases, address);
    case 'bucket':
      return rowEntity('bucket', deployed.buckets, address);
    default:
      return [];
  }
}

/** Every node of the environment's topology, in topology order, with the platform rows it deployed to, joined by `logicalId`. The root's is the Project. */
export function deployedNodes(deployed: DeployedEnvironment): DeployedNode[] {
  return deployed.nodes.map((node) => {
    const kind = kindOf(node);
    return { address: node.logicalId, kind, entities: entitiesOf(deployed, node, kind) };
  });
}
