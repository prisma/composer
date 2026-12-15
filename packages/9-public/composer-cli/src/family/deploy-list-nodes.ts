import type { DeployedEntity } from '@internal/core/deploy';
import {
  type DeployedEnvironment,
  platformEntities,
  RESOURCE_ROW_KINDS,
} from '@internal/lowering/deployed';

/** One node of `deploy list`: what it is, and the platform resources it has now. */
export interface DeployListNode {
  readonly address: string;
  readonly kind: string;
  readonly entities: readonly DeployedEntity[];
}

type TopologyNode = DeployedEnvironment['nodes'][number];

function kindOf(node: TopologyNode): string {
  if (node.kind !== 'resource') return node.kind;
  if (node.type === undefined) return 'resource';
  return RESOURCE_ROW_KINDS.get(node.type) ?? node.type;
}

/** Every node of the environment's topology, in topology order. */
export function deployListNodes(deployed: DeployedEnvironment): DeployListNode[] {
  return deployed.nodes.map((node) => ({
    address: node.logicalId,
    kind: kindOf(node),
    entities: platformEntities(deployed, node),
  }));
}
