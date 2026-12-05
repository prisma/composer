/**
 * The template form of the `composer` section: an app of Services, each built and started by
 * the commands its author wrote. `simpleConfig()` writes the same section a user would write by
 * hand, so moving to code later keeps every Service and its address.
 */

import { appRoot } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import { SERVICE_BUILD_TYPE, type ServiceBuildAdapter } from '@internal/lowering/compute';
import { ComputeService, compute } from '../compute.ts';
import { PRISMA_CLOUD_EXTENSION_ID } from '../extension-id.ts';
import { assertVariableName } from '../variable-name.ts';
import { prismaCloud, prismaState } from './extension.ts';

/** How one Service is built and started. Commands run in the Service folder, as written. */
export interface ServiceOptions {
  /** The command that builds the Service. */
  readonly build: string;
  /** The command that starts the built Service. It must listen on the port in `PORT`. */
  readonly start: string;
  /** The command that installs the Service's dependencies before the build. */
  readonly install?: string;
  /** The Service folder, relative to `prisma.config.ts`. Defaults to the folder of `prisma.config.ts`. */
  readonly dir?: string;
  /** The port the Service listens on. Defaults to 3000. */
  readonly port?: number;
}

const SERVICE_TEMPLATE: unique symbol = Symbol.for('prisma:prisma-cloud-service-template');

/** One entry of `simpleConfig()`: a Service and the commands that build and start it. */
export interface ServiceTemplate {
  readonly [SERVICE_TEMPLATE]: true;
  readonly options: ServiceOptions;
}

const OPTION_NAMES: ReadonlySet<string> = new Set(['build', 'start', 'install', 'dir', 'port']);

function requireCommand(options: ServiceOptions, field: 'build' | 'start' | 'install'): void {
  const value: unknown = options[field];
  if (value === undefined && field === 'install') return;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `service() needs \`${field}\`: the command that ${field}s the Service, as you would type it in its folder.`,
    );
  }
}

/** A Service of `simpleConfig()`, built and started by the commands written here. */
export function service(options: ServiceOptions): ServiceTemplate {
  for (const name of Object.keys(options)) {
    if (!OPTION_NAMES.has(name)) {
      throw new Error(
        `service() has no option \`${name}\`. Its options are ${[...OPTION_NAMES].join(', ')}.`,
      );
    }
  }
  requireCommand(options, 'build');
  requireCommand(options, 'start');
  requireCommand(options, 'install');
  if (options.dir !== undefined && (typeof options.dir !== 'string' || options.dir.length === 0)) {
    throw new Error('service() `dir` must name the Service folder, relative to prisma.config.ts.');
  }
  const { port } = options;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`service() \`port\` must be a whole number from 1 to 65535, got ${port}.`);
  }
  return Object.freeze({
    [SERVICE_TEMPLATE]: true as const,
    options: Object.freeze({ ...options }),
  });
}

function isServiceTemplate(value: unknown): value is ServiceTemplate {
  return (
    typeof value === 'object' &&
    value !== null &&
    SERVICE_TEMPLATE in value &&
    value[SERVICE_TEMPLATE] === true
  );
}

/** The project variable that holds an entry's URL: `api` → `API_URL`. */
export const urlVariableName = (entry: string): string =>
  `${entry.toUpperCase().replaceAll('-', '_')}_URL`;

/** The `module` of every template Service's build: the file its boot wrapper is built from. */
const TEMPLATE_SERVICE_MODULE = new URL('./template-service.mjs', import.meta.url).href;

function templateNode(entry: string, options: ServiceOptions, urlVariable: string) {
  const build: ServiceBuildAdapter = {
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: SERVICE_BUILD_TYPE,
    module: TEMPLATE_SERVICE_MODULE,
    entry: '.prisma/launcher.mjs',
    dir: options.dir ?? '.',
    build: options.build,
    start: options.start,
    ...(options.install !== undefined ? { install: options.install } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
  };
  const node = compute({ name: entry, deps: {}, build });
  return Object.freeze(new ComputeService(node, true, urlVariable));
}

/**
 * The `composer` section of an app made of the Services in `entries`, deployed to Prisma Cloud.
 * Each entry's key is its Service's name. Every Service gets every Service's URL as
 * `<NAME>_URL`, for example `API_URL` for `api`.
 */
export function simpleConfig(
  name: string,
  entries: Readonly<Record<string, ServiceTemplate>>,
): PrismaAppConfig {
  const names = Object.keys(entries);
  if (names.length === 0) {
    throw new Error(
      `simpleConfig("${name}") needs at least one Service, such as { api: service({ build, start }) }.`,
    );
  }
  const byVariable = new Map<string, string>();
  const nodes = names.map((entry) => {
    const template = entries[entry];
    if (!isServiceTemplate(template)) {
      throw new Error(
        `simpleConfig("${name}"): entry "${entry}" is not a Service. Write it as service({ build, start }).`,
      );
    }
    const urlVariable = urlVariableName(entry);
    assertVariableName(urlVariable, `simpleConfig(): the URL variable of "${entry}"`, 'API_URL');
    const taken = byVariable.get(urlVariable);
    if (taken !== undefined) {
      throw new Error(
        `simpleConfig("${name}"): entries "${taken}" and "${entry}" would both write their URL to ${urlVariable}. Rename one of them.`,
      );
    }
    byVariable.set(urlVariable, entry);
    return {
      entry,
      port: template.options.port,
      node: templateNode(entry, template.options, urlVariable),
    };
  });

  return {
    app: appRoot(name, ({ provision }) => {
      for (const { entry, port, node } of nodes) {
        provision(node, { id: entry, ...(port !== undefined ? { params: { port } } : {}) });
      }
    }),
    extensions: [prismaCloud()],
    state: prismaState(),
  };
}
