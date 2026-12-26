import type { Graph, ResourceNode } from '@internal/core';
import { resource } from '@internal/core';
import { PRISMA_CLOUD_EXTENSION_ID } from './extension-id.ts';
import { isUrlVariableNode, publishedServiceAddress, urlVariables } from './url-variable.ts';

const RESOURCE_VARIABLES_NODE_TYPE = 'resource-variables';

/** The value of a database's or bucket's variable, by what it holds. */
export type ResourceOutput = 'url' | 'pooledUrl' | 'bucket' | 'accessKeyId' | 'secretAccessKey';

const RESOURCE_OUTPUTS: ReadonlySet<string> = new Set<ResourceOutput>([
  'url',
  'pooledUrl',
  'bucket',
  'accessKeyId',
  'secretAccessKey',
]);

/** The template variables that hold a sibling database's or bucket's connection details. */
export type ResourceVariablesNode = ResourceNode<
  undefined,
  Record<never, never>,
  { readonly resource: string; readonly variables: Readonly<Record<string, ResourceOutput>> }
>;

/** The variables in `variables`, each holding an output of the database or bucket provisioned beside this node as `resource`. */
export function resourceVariables(opts: {
  id: string;
  resource: string;
  variables: Readonly<Record<string, ResourceOutput>>;
}): ResourceVariablesNode {
  return resource({
    name: opts.id,
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: RESOURCE_VARIABLES_NODE_TYPE,
    props: { resource: opts.resource, variables: opts.variables },
  });
}

/** A node that declares template variables, which are not part of the application topology. */
export function writesTemplateVariables(node: ResourceNode): boolean {
  return (
    isUrlVariableNode(node) ||
    (node.extension === PRISMA_CLOUD_EXTENSION_ID && node.type === RESOURCE_VARIABLES_NODE_TYPE)
  );
}

/** One variable that every Service of a template app receives, and where its value comes from. */
export interface TemplateVariable {
  /** The node that writes it. */
  readonly address: string;
  readonly name: string;
  /** The address of the Service or resource whose value it holds. */
  readonly source: string;
  /** `endpoint-url` for a Service's URL; otherwise the resource output it holds. */
  readonly output: 'endpoint-url' | ResourceOutput;
}

function isResourceOutput(value: unknown): value is ResourceOutput {
  return typeof value === 'string' && RESOURCE_OUTPUTS.has(value);
}

/** Every template variable of the graph: the Services' URLs, then the databases' and buckets' details. */
export function templateVariables(graph: Graph): readonly TemplateVariable[] {
  const urls = urlVariables(graph).map(
    ({ address, name, service }): TemplateVariable => ({
      address,
      name,
      source: service,
      output: 'endpoint-url',
    }),
  );
  const details = graph.nodes.flatMap(({ id, node }) => {
    if (
      node.kind !== 'resource' ||
      node.extension !== PRISMA_CLOUD_EXTENSION_ID ||
      node.type !== RESOURCE_VARIABLES_NODE_TYPE
    ) {
      return [];
    }
    const { resource: sibling, variables } = node.props;
    if (typeof sibling !== 'string' || typeof variables !== 'object' || variables === null) {
      throw new Error(
        `The template variables node "${id}" has no resource or variables in its props.`,
      );
    }
    return Object.entries(variables).map(([name, output]): TemplateVariable => {
      if (!isResourceOutput(output)) {
        throw new Error(`The template variable ${name} of "${id}" names no output Composer knows.`);
      }
      return { address: id, name, source: publishedServiceAddress(id, sibling), output };
    });
  });
  return [...urls, ...details];
}

/** Whether the app is a template app: its Services read their configuration from the environment, so any variable may matter to any of them (ADR-0069). */
export function isTemplateApp(graph: Graph): boolean {
  return templateVariables(graph).length > 0;
}

/**
 * The variable by which releases before 0.45.0 marked the variable `name`, stored on the branch, as written by Composer. The double underscore keeps it
 * apart from every key `composerKey` derives, whose segments never start with one.
 */
export const templateVariableMarkerKey = (name: string): string => `COMPOSER__OWNS_${name}`;
