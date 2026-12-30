/** Pipeline step 5: assembles each service's deploy artifact via its build descriptor at config.extensions[build.extension].nodes[build.type] — or, under `prisma dev`, records the dev server that descriptor declares instead (ADR-0056). */
import type { Graph, GraphNode, ServiceNode } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import type { Bundle, DevServer } from '@internal/core/deploy';
import { CliStructuredError } from '@internal/foundation/errors';
import { AssembleError } from './assemble-error.ts';

export interface AssembledServices {
  /** One bundle per assembled service, keyed by the service's full hierarchical address (its graph id). A service with a dev server has none. */
  readonly bundles: Record<string, Bundle>;
  /** One dev server per service that runs one, keyed by address (ADR-0056). Empty under `prisma deploy`. */
  readonly devServers: Record<string, DevServer>;
}

export interface AssembleOptions {
  /** The absolute directory of the declaring prisma.config.ts, handed to every build descriptor. */
  readonly configDirectory: string;
  /** Ask each service's build descriptor for a dev server before assembling it; a service that has one is not assembled (ADR-0056). `prisma dev` passes `true`, `prisma deploy` `false`. */
  readonly devServers?: boolean;
}

/** What a build adapter measured during one assemble, for progress output. Never read here. */
export type AssembleReport = (data: Readonly<Record<string, string | number>>) => void;

/** Assembles one service node — the seam tests substitute to avoid a real build. */
export type RunAssembler = (
  node: ServiceNode,
  address: string,
  cwd: string,
  report?: AssembleReport,
  warn?: (text: string) => void,
) => Promise<Bundle>;

/** One service's assemble starting, warning or finishing, for a caller that reports progress. `data` and `text` are what the build adapter reported. */
export type AssembleEvent =
  | { readonly kind: 'service-started'; readonly address: string }
  | { readonly kind: 'service-warning'; readonly address: string; readonly text: string }
  | {
      readonly kind: 'service-assembled';
      readonly address: string;
      readonly data: Readonly<Record<string, string | number>>;
    };

/**
 * The registry route for one service's build: extension by
 * `build.extension`, node descriptor by `build.type`, kind must be "build".
 * The CLI's coverage validation reports the same misses earlier with the
 * config fix; these errors are the backstop for programmatic callers.
 */
function buildDescriptorAssemble(
  config: PrismaAppConfig,
  node: ServiceNode,
  address: string,
  cwd: string,
  configDirectory: string,
  report: AssembleReport | undefined,
  warn: ((text: string) => void) | undefined,
): Promise<Bundle> {
  const { extension, type } = node.build;
  const extensionDescriptor = config.extensions.find((candidate) => candidate.id === extension);
  if (extensionDescriptor === undefined) {
    throw new AssembleError(
      'ASSEMBLE.EXTENSION_MISSING',
      `No extension "${extension}" is configured (needed by service "${node.name}"'s build).`,
      { fix: 'Add it to `extensions` in the `deploy` section of prisma.config.ts.' },
    );
  }
  const nodeDescriptor = extensionDescriptor.nodes[type];
  if (nodeDescriptor === undefined) {
    throw new AssembleError(
      'ASSEMBLE.DESCRIPTOR_MISSING',
      `Extension "${extension}" has no descriptor for build type "${type}".`,
      { why: `Known types: ${Object.keys(extensionDescriptor.nodes).join(', ')}.` },
    );
  }
  if (nodeDescriptor.kind !== 'build') {
    throw new AssembleError(
      'ASSEMBLE.DESCRIPTOR_KIND_MISMATCH',
      `Extension "${extension}"'s descriptor for type "${type}" is a "${nodeDescriptor.kind}" descriptor.`,
      { why: 'Assembling a service build needs a "build" descriptor.' },
    );
  }
  return nodeDescriptor.assemble({
    build: node.build,
    address,
    cwd,
    configDirectory,
    report,
    warn,
  });
}

/**
 * The dev server a service's build descriptor declares, or `undefined` when it
 * declares none — including when the registry route misses, which the
 * assemble that follows reports with its own pinned error.
 */
async function buildDescriptorServe(
  config: PrismaAppConfig,
  node: ServiceNode,
  address: string,
  configDirectory: string,
): Promise<DevServer | undefined> {
  const { extension, type } = node.build;
  const nodeDescriptor = config.extensions.find((candidate) => candidate.id === extension)?.nodes[
    type
  ];
  if (nodeDescriptor?.kind !== 'build' || nodeDescriptor.serve === undefined) return undefined;
  try {
    return await nodeDescriptor.serve({ build: node.build, address, configDirectory });
  } catch (error) {
    if (CliStructuredError.is(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new CliStructuredError(
      'DEV.DEV_SERVER_UNAVAILABLE',
      `service "${address}" cannot run its dev server: ${message}`,
      { meta: { address }, cause: error },
    );
  }
}

export async function assembleServices(
  graph: Graph,
  config: PrismaAppConfig,
  cwd: string,
  run: RunAssembler | undefined,
  onEvent: ((event: AssembleEvent) => void) | undefined,
  options: AssembleOptions,
): Promise<AssembledServices> {
  const runAssembler: RunAssembler =
    run ??
    ((node, address, nodeCwd, report, warn) =>
      buildDescriptorAssemble(
        config,
        node,
        address,
        nodeCwd,
        options.configDirectory,
        report,
        warn,
      ));
  const serviceNodes = graph.nodes.filter(
    (n): n is GraphNode & { node: ServiceNode } => n.node.kind === 'service',
  );
  if (serviceNodes.length === 0) {
    throw new AssembleError(
      'ASSEMBLE.SERVICE_MISSING',
      'The loaded graph has no service to assemble.',
    );
  }

  const bundles: Record<string, Bundle> = {};
  const devServers: Record<string, DevServer> = {};
  for (const { id, node } of serviceNodes) {
    if (options.devServers === true) {
      const server = await buildDescriptorServe(config, node, id, options.configDirectory);
      if (server !== undefined) {
        devServers[id] = server;
        continue;
      }
    }
    onEvent?.({ kind: 'service-started', address: id });
    const data: Record<string, string | number> = {};
    let artifact: Bundle;
    try {
      artifact = await runAssembler(
        node,
        id,
        cwd,
        (reported) => Object.assign(data, reported),
        (text) => onEvent?.({ kind: 'service-warning', address: id, text }),
      );
    } catch (error) {
      // A foreign build failure (the RunAssembler or a descriptor's own
      // assemble) is structured here, at the loop that knows the address
      // (base-type rule 6); an already-structured error passes through.
      if (CliStructuredError.is(error)) throw error;
      throw new AssembleError(
        'ASSEMBLE.BUILD_FAILED',
        error instanceof Error ? error.message : String(error),
        { meta: { address: id }, cause: error },
      );
    }
    bundles[id] = artifact;
    onEvent?.({ kind: 'service-assembled', address: id, data });
  }
  return { bundles, devServers };
}
