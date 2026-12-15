import { type DeployedEnvironment, RESOURCE_ROW_KINDS } from '@internal/lowering/deployed';
import { pendingPublicUrlLines } from './pending-public-url-text.ts';

/** One row of `deploy list`: a topology node and the platform row it deployed to. */
export interface DeployedNode {
  readonly address: string;
  readonly kind: string;
  readonly platformId: string | null;
  readonly url: string | null;
  /** A public URL's hostname, when it has a RoutingUrl. */
  readonly hostname?: string;
  /** What a person needs to know that the other fields do not say. */
  readonly note?: string;
}

type TopologyNode = DeployedEnvironment['nodes'][number];

function kindOf(node: TopologyNode): string {
  if (node.parentLogicalId === null) return 'project';
  if (node.kind === 'resource') {
    if (node.type === undefined) return 'resource';
    const rowKind = RESOURCE_ROW_KINDS.get(node.type);
    if (rowKind === 'database') return 'postgres';
    return rowKind ?? node.type;
  }
  return node.kind;
}

function rowId(rows: readonly { id: string; logicalId: string | null }[], logicalId: string) {
  return rows.find((row) => row.logicalId === logicalId)?.id ?? null;
}

function publicUrlNode(deployed: DeployedEnvironment, address: string): DeployedNode {
  const kind = 'public-url';
  const base = { address, kind, platformId: null, url: null };
  if (deployed.routingUrlsFailure !== undefined) {
    return {
      ...base,
      note: `Could not read this Branch's custom domains: ${deployed.routingUrlsFailure}`,
    };
  }
  const row = deployed.routingUrls.find((url) => url.logicalId === address);
  if (row === undefined)
    return { ...base, note: 'No custom domain on this Branch has this address yet.' };
  const found = { ...base, platformId: row.id, hostname: row.hostname };
  return row.status === 'active'
    ? { ...found, url: `https://${row.hostname}` }
    : { ...found, note: pendingPublicUrlLines(row, 'sentence').join(' ') };
}

function deployedNode(deployed: DeployedEnvironment, node: TopologyNode): DeployedNode {
  const kind = kindOf(node);
  const address = node.logicalId;
  switch (kind) {
    case 'project':
      return { address, kind, platformId: deployed.projectId, url: null };
    case 'service': {
      const row = deployed.services.find((service) => service.logicalId === address);
      return {
        address,
        kind,
        platformId: row?.id ?? null,
        url: row?.appEndpointDomain ?? null,
      };
    }
    case 'postgres':
      return { address, kind, platformId: rowId(deployed.databases, address), url: null };
    case 'bucket':
      return { address, kind, platformId: rowId(deployed.buckets, address), url: null };
    case 'public-url':
      return publicUrlNode(deployed, address);
    default:
      return { address, kind, platformId: null, url: null };
  }
}

/** Every node of the environment's topology, in topology order, joined by `logicalId` to the platform row it deployed to. The root's row is the Project. */
export function deployedNodes(deployed: DeployedEnvironment): DeployedNode[] {
  return deployed.nodes.map((node) => deployedNode(deployed, node));
}
