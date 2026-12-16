import type { DeployedEntity } from '@internal/core/deploy';
import {
  type DeployedEnvironment,
  platformEntities,
  RESOURCE_ROW_KINDS,
  ROUTING_URL_NODE_TYPES,
} from '@internal/lowering/deployed';
import { pendingPublicUrlLines } from './pending-public-url-text.ts';

/** One node of `deploy list`: what it is, and the platform resources it has now. */
export interface DeployListNode {
  readonly address: string;
  readonly kind: string;
  readonly entities: readonly DeployedEntity[];
  /** What a person needs to know that the other fields do not say. */
  readonly note?: string;
}

type TopologyNode = DeployedEnvironment['nodes'][number];

function kindOf(node: TopologyNode): string {
  if (node.kind !== 'resource') return node.kind;
  if (node.type === undefined) return 'resource';
  return RESOURCE_ROW_KINDS.get(node.type) ?? node.type;
}

function publicUrlNote(deployed: DeployedEnvironment, address: string): string | undefined {
  if (deployed.routingUrlsFailure !== undefined) {
    return `Could not read this Branch's custom domains: ${deployed.routingUrlsFailure}`;
  }
  const row = deployed.routingUrls.find((url) => url.logicalId === address);
  if (row === undefined) return 'No custom domain on this Branch has this address yet.';
  return row.status === 'active' ? undefined : pendingPublicUrlLines(row, 'sentence').join(' ');
}

function noteOf(deployed: DeployedEnvironment, node: TopologyNode): string | undefined {
  return node.kind === 'resource' &&
    node.type !== undefined &&
    ROUTING_URL_NODE_TYPES.has(node.type)
    ? publicUrlNote(deployed, node.logicalId)
    : undefined;
}

/** Every node of the environment's topology, in topology order. */
export function deployListNodes(deployed: DeployedEnvironment): DeployListNode[] {
  return deployed.nodes.map((node) => {
    const note = noteOf(deployed, node);
    return {
      address: node.logicalId,
      kind: kindOf(node),
      entities: platformEntities(deployed, node),
      ...(note === undefined ? {} : { note }),
    };
  });
}
