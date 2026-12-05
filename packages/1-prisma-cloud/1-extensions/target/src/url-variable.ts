import type { Graph, ResourceNode } from '@internal/core';
import { resource } from '@internal/core';
import { PRISMA_CLOUD_EXTENSION_ID } from './extension-id.ts';

const URL_VARIABLE_NODE_TYPE = 'url-variable';

/** A project variable that holds a sibling Service's URL, written by the deploy. */
export type UrlVariableNode = ResourceNode<
  undefined,
  Record<never, never>,
  { readonly name: string; readonly service: string }
>;

/** The variable `name`, holding the URL of the Service provisioned beside this node as `service`. */
export function urlVariable(opts: { id: string; name: string; service: string }): UrlVariableNode {
  return resource({
    name: opts.id,
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: URL_VARIABLE_NODE_TYPE,
    props: { name: opts.name, service: opts.service },
  });
}

/** The address of the Service a URL variable at `address` publishes: its sibling `service`. */
export function publishedServiceAddress(address: string, service: string): string {
  const parent = address.slice(0, address.lastIndexOf('.'));
  return parent.length === 0 ? service : `${parent}.${service}`;
}

export function isUrlVariableNode(node: ResourceNode): boolean {
  return node.extension === PRISMA_CLOUD_EXTENSION_ID && node.type === URL_VARIABLE_NODE_TYPE;
}

export interface UrlVariable {
  readonly address: string;
  readonly name: string;
  readonly service: string;
}

export function urlVariables(graph: Graph): readonly UrlVariable[] {
  return graph.nodes.flatMap(({ id, node }) => {
    if (node.kind !== 'resource' || !isUrlVariableNode(node)) return [];
    const { name, service } = node.props;
    if (typeof name !== 'string' || typeof service !== 'string') {
      throw new Error(`The URL variable node "${id}" has no name or service in its props.`);
    }
    return [{ address: id, name, service: publishedServiceAddress(id, service) }];
  });
}

/**
 * The row that marks the variable `name` as written by Composer. The double underscore keeps it
 * apart from every key `composerKey` derives, whose segments never start with one.
 */
export const urlVariableMarkerKey = (name: string): string => `COMPOSER__OWNS_${name}`;
