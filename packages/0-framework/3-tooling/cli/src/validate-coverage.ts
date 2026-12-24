/**
 * Pipeline step: registry coverage. Every provisioned node's
 * `(extension, type)` — and every service's build descriptor's — must have a
 * registry entry of the right kind in the loaded config, BEFORE any slow
 * assembly work; the error names the missing extension and the config fix.
 * `lower()` re-checks the same relation inside the stack effect (the
 * backstop for programmatic callers); this check is the CLI's fail-fast UX.
 */
import type { Graph } from '@internal/core';
import type { ExtensionDescriptor, NodeDescriptor, PrismaAppConfig } from '@internal/core/config';
import { CliStructuredError } from '@internal/foundation/errors';

function lookup(
  extensions: ReadonlyMap<string, ExtensionDescriptor>,
  extension: string,
  type: string,
  expectedKind: NodeDescriptor['kind'],
  what: string,
): void {
  const ext = extensions.get(extension);
  if (ext === undefined) {
    throw new CliStructuredError(
      'CONFIG.EXTENSION_MISSING',
      `No extension "${extension}" is configured (needed by ${what}).`,
      {
        fix:
          'Add it to `extensions` in the `deploy` section of prisma.config.ts ' +
          '(import its /control entry and list its descriptor).',
        meta: { extension, type },
      },
    );
  }
  const descriptor = ext.nodes[type];
  if (descriptor === undefined) {
    throw new CliStructuredError(
      'CONFIG.DESCRIPTOR_MISSING',
      `Extension "${extension}" has no descriptor for node type "${type}" (needed by ${what}).`,
      {
        why: `Known types: ${Object.keys(ext.nodes).join(', ')}.`,
        meta: { extension, type },
      },
    );
  }
  if (descriptor.kind !== expectedKind) {
    throw new CliStructuredError(
      'CONFIG.DESCRIPTOR_KIND_MISMATCH',
      `Extension "${extension}"'s descriptor for node type "${type}" is a "${descriptor.kind}" ` +
        `descriptor — ${what} needs a "${expectedKind}" descriptor.`,
      { meta: { extension, type, kind: descriptor.kind } },
    );
  }
}

/** Throws a structured CONFIG.* error on the first uncovered `(extension, type)`; silent when the config covers the whole graph. */
export function validateRegistryCoverage(graph: Graph, config: PrismaAppConfig): void {
  const extensions = new Map(config.extensions.map((descriptor) => [descriptor.id, descriptor]));

  for (const { id, node } of graph.nodes) {
    if (node.kind === 'resource') {
      lookup(extensions, node.extension, node.type, 'resource', `resource node "${id}"`);
      continue;
    }
    if (node.kind !== 'service') continue;
    lookup(extensions, node.extension, node.type, 'service', `service node "${id}"`);
    lookup(
      extensions,
      node.build.extension,
      node.build.type,
      'build',
      `service node "${id}"'s build descriptor`,
    );
  }
}

/** Refuses an extension that manages resources but does not say which of them hold data, because a deploy could then delete some without asking. */
export function validateDataResources(extensions: readonly ExtensionDescriptor[]): void {
  for (const { id, providers, dataResources } of extensions) {
    if (providers === undefined || dataResources !== undefined) continue;
    throw new CliStructuredError(
      'DEPS.EXTENSION_INCOMPATIBLE',
      `The extension ${id} does not say which of its resources hold data, so a deploy could delete a database without asking.`,
      {
        why: 'Every extension with `providers` declares `dataResources`. An extension made for an older Composer has none.',
        fix: `Install the same Composer version of ${id} as the Composer that runs the deploy. If the extension is your own, add \`dataResources\` to its descriptor; \`{}\` says that none of its resources hold data.`,
        meta: { extension: id },
      },
    );
  }
}
