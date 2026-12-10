import { appRoot } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import { COMMANDS_BUILD_TYPE, type CommandsBuildAdapter } from '@internal/lowering/compute';
import { compute } from '../compute.ts';
import { PRISMA_CLOUD_EXTENSION_ID } from '../extension-id.ts';
import { urlVariable } from '../url-variable.ts';
import { assertVariableName } from '../variable-name.ts';
import { prismaCloud, prismaState } from './extension.ts';

/** How one Service is built and started. Commands run in the Service folder, as written. */
export interface ServiceOptions {
  /** The command that builds the Service. */
  readonly build: string;
  /** The command that starts the built Service. It must listen on the port in `PORT`. */
  readonly start: string;
  /** The command that installs the Service's dependencies before the build. */
  readonly install: string;
  /** The Service's provision id, which makes its address. Defaults to the entry's key. */
  readonly id?: string;
  /** The Service folder, relative to `prisma.config.ts`. Defaults to the folder of `prisma.config.ts`. */
  readonly dir?: string;
  /** The port the Service listens on. Defaults to 3000. */
  readonly port?: number;
}

const SERVICE_TEMPLATE: unique symbol = Symbol.for('prisma:prisma-cloud-service-template');

/** One entry of `config()`: a Service and the commands that build and start it. */
export interface ServiceTemplate {
  readonly [SERVICE_TEMPLATE]: true;
  readonly options: ServiceOptions;
}

const OPTION_NAMES: ReadonlySet<string> = new Set([
  'build',
  'start',
  'install',
  'id',
  'dir',
  'port',
]);

const COMMANDS = {
  install: "installs the Service's dependencies",
  build: 'builds the Service',
  start: 'starts the Service',
} as const;

function requireCommand(options: ServiceOptions, field: keyof typeof COMMANDS): void {
  const value: unknown = options[field];
  if (typeof value === 'string' && value.trim().length > 0) return;
  throw new Error(
    `service() needs \`${field}\`: the command that ${COMMANDS[field]}, as you would type it in its folder.`,
  );
}

const PROVISION_ID = /^[A-Za-z0-9]+$/;

/** A Service of `config()`, built and started by the commands written here. */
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
  if (
    options.id !== undefined &&
    (typeof options.id !== 'string' || !PROVISION_ID.test(options.id))
  ) {
    throw new Error(
      `service() \`id\` "${String(options.id)}" can't be used. It is the Service's provision id, which takes only letters and digits.`,
    );
  }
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
export const urlVariableName = (entry: string): string => `${entry.toUpperCase()}_URL`;

const ENTRY_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/** The provision id of the node that writes an entry's URL variable. Lower case, like the variable ignores case, so a key that changes only its case keeps the node and its rows. */
const urlNodeId = (entry: string): string => `${entry.toLowerCase()}Url`;

function templateNode(id: string, options: ServiceOptions) {
  const build: CommandsBuildAdapter = {
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: COMMANDS_BUILD_TYPE,
    dir: options.dir ?? '.',
    install: options.install,
    build: options.build,
    start: options.start,
    ...(options.port !== undefined ? { port: options.port } : {}),
  };
  return compute({ name: id, deps: {}, build });
}

/**
 * The `deploy` section of an app made of the Services in `entries`, deployed to Prisma Cloud.
 * Each entry's key is its Service's provision id, unless the entry sets `id`. Every Service gets
 * every Service's URL as `<KEY>_URL`, for example `API_URL` for `api`.
 */
export function config(
  name: string,
  entries: Readonly<Record<string, ServiceTemplate>>,
): PrismaAppConfig {
  const names = Object.keys(entries);
  if (names.length === 0) {
    throw new Error(
      `config("${name}") needs at least one Service, such as { api: service({ install, build, start }) }.`,
    );
  }
  const byVariable = new Map<string, string>();
  const byId = new Map<string, string>();
  const claim = (id: string, owner: string) => {
    const taken = byId.get(id);
    if (taken !== undefined) {
      throw new Error(
        `config("${name}"): ${taken} and ${owner} would both have the provision id "${id}". Change an entry's key or its \`id\`.`,
      );
    }
    byId.set(id, owner);
  };
  const nodes = names.map((entry) => {
    const template = entries[entry];
    if (!isServiceTemplate(template)) {
      throw new Error(
        `config("${name}"): entry "${entry}" is not a Service. Write it as service({ install, build, start }).`,
      );
    }
    if (!ENTRY_NAME.test(entry)) {
      throw new Error(
        `config("${name}"): the entry name "${entry}" can't be used. An entry name takes only letters and digits, because it is the Service's provision id unless the entry sets \`id\`, and it starts with a letter because its URL variable (API_URL for api) must.`,
      );
    }
    const variable = urlVariableName(entry);
    assertVariableName(variable, `config(): the URL variable of "${entry}"`, 'API_URL');
    const taken = byVariable.get(variable);
    if (taken !== undefined) {
      throw new Error(
        `config("${name}"): entries "${taken}" and "${entry}" would both write their URL to ${variable}. Rename one of them.`,
      );
    }
    byVariable.set(variable, entry);
    const id = template.options.id ?? entry;
    return {
      entry,
      id,
      port: template.options.port,
      node: templateNode(id, template.options),
      url: urlVariable({ id: urlNodeId(entry), name: variable, service: id }),
    };
  });
  for (const { entry, id } of nodes) claim(id, `the Service of entry "${entry}"`);
  for (const { entry } of nodes) {
    claim(urlNodeId(entry), `the node that writes the URL variable of entry "${entry}"`);
  }

  return {
    app: appRoot(name, ({ provision }) => {
      for (const { entry, id, port, node, url } of nodes) {
        provision(node, { id, ...(port !== undefined ? { params: { port } } : {}) });
        provision(url, { id: urlNodeId(entry) });
      }
    }),
    extensions: [prismaCloud()],
    state: prismaState(),
  };
}
