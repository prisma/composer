import type { Graph, ResourceNode } from '@internal/core';
import { resource } from '@internal/core';
import { PRISMA_CLOUD_EXTENSION_ID } from './extension-id.ts';
import { assertVariableName } from './variable-name.ts';

const URL_VARIABLE_NODE_TYPE = 'url-variable';

/** A template variable that holds a sibling Service's URL. */
export type UrlVariableNode = ResourceNode<
  undefined,
  Record<never, never>,
  { readonly name: string; readonly service: string }
>;

const ENTRY_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

export const isEntryName = (entry: string): boolean => ENTRY_NAME.test(entry);

/** The template variable that holds an entry's URL: `api` → `API_URL`. */
export const urlVariableName = (entry: string): string => `${entry.toUpperCase()}_URL`;

/** The provision id of the node that writes a Service's URL variable. Lower case, like the variable ignores case, so a key that changes only its case keeps the node and its rows. */
export const urlNodeId = (entry: string): string => `${entry.toLowerCase()}Url`;

/**
 * Gives every Service of a template app the URL of the Service with the provision id `service`, as `config()` does.
 * `key` names the variable, by default `service`: `web` gives `WEB_URL`.
 * An app with one such node is a template app: a change to any variable on the platform redeploys every service.
 * For tools that write a template app out as code. In your own code, use the service's `origin()` for its own URL and a connection for another's.
 */
export function urlVariable(opts: { service: string; key?: string }): UrlVariableNode {
  const { service, key = service } = opts;
  if (!isEntryName(key)) {
    throw new Error(
      `urlVariable() \`key\` "${key}" can't be used. It is \`service\` unless you set it, and takes only letters and digits and starts with a letter, because it names the variable (WEB_URL for web).`,
    );
  }
  const name = urlVariableName(key);
  assertVariableName(name, `urlVariable() \`key\` "${key}":`, 'WEB_URL');
  return resource({
    name: urlNodeId(key),
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: URL_VARIABLE_NODE_TYPE,
    props: { name, service },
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
