import { appRoot } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import { COMMANDS_BUILD_TYPE, type CommandsBuildAdapter } from '@internal/lowering/compute';
import { bucket as bucketResource } from '../bucket.ts';
import { compute } from '../compute.ts';
import { PRISMA_CLOUD_EXTENSION_ID } from '../extension-id.ts';
import { rawPostgres } from '../raw-postgres.ts';
import { type ResourceOutput, resourceVariables } from '../template-variables.ts';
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
  readonly install?: string;
  /**
   * A command `prisma deploy` runs on the deploying machine, in the Service folder, after the
   * app's databases and buckets exist and before any Service is deployed, such as
   * `npx prisma migrate deploy`. It gets every variable of the app. It runs on every deploy, so
   * it must be safe to repeat, and its changes must work with the version of the app still
   * serving. When it fails, the deploy stops and the running version keeps serving.
   */
  readonly release?: string;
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

const OPTION_NAMES: ReadonlySet<string> = new Set([
  'build',
  'start',
  'install',
  'release',
  'dir',
  'port',
]);

type CommandField = 'build' | 'start' | 'install' | 'release';

const OPTIONAL_COMMANDS: ReadonlySet<CommandField> = new Set(['install', 'release']);

function requireCommand(options: ServiceOptions, field: CommandField): void {
  const value: unknown = options[field];
  const optional = OPTIONAL_COMMANDS.has(field);
  if (value === undefined && optional) return;
  if (typeof value === 'string' && value.trim().length > 0) return;
  if (optional) {
    throw new Error(`service() \`${field}\` is empty: leave it out, or write the command.`);
  }
  throw new Error(
    `service() needs \`${field}\`: the command that ${field}s the Service, as you would type it in its folder.`,
  );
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
  requireCommand(options, 'release');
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

const RESOURCE_TEMPLATE: unique symbol = Symbol.for('prisma:prisma-cloud-resource-template');

/** One entry of `simpleConfig()`: a Prisma Postgres database or an object storage bucket. */
export interface ResourceTemplate {
  readonly [RESOURCE_TEMPLATE]: 'database' | 'bucket';
}

/**
 * A Prisma Postgres database of `simpleConfig()`. Every Service gets its direct connection string
 * as `<ENTRY>_URL` and its pooled one as `<ENTRY>_URL_POOLED`: `DATABASE_URL` and
 * `DATABASE_URL_POOLED` for an entry named `database`. Each preview environment gets its own.
 */
export function prismaPostgres(): ResourceTemplate {
  return Object.freeze({ [RESOURCE_TEMPLATE]: 'database' as const });
}

/**
 * An object storage bucket of `simpleConfig()`. Every Service gets its S3 endpoint, bucket name
 * and read-write key as `<ENTRY>_ENDPOINT`, `<ENTRY>_BUCKET`, `<ENTRY>_ACCESS_KEY_ID` and
 * `<ENTRY>_SECRET_ACCESS_KEY`. Each preview environment gets its own.
 */
export function bucket(): ResourceTemplate {
  return Object.freeze({ [RESOURCE_TEMPLATE]: 'bucket' as const });
}

function resourceTemplateKind(value: unknown): 'database' | 'bucket' | undefined {
  if (typeof value !== 'object' || value === null || !(RESOURCE_TEMPLATE in value)) {
    return undefined;
  }
  const kind = value[RESOURCE_TEMPLATE];
  return kind === 'database' || kind === 'bucket' ? kind : undefined;
}

/** The project variable that holds an entry's URL: `api` → `API_URL`. */
export const urlVariableName = (entry: string): string => `${entry.toUpperCase()}_URL`;

/** The variables a database or bucket entry writes, by name, with the output each holds. */
function resourceVariableNames(
  entry: string,
  kind: 'database' | 'bucket',
): Readonly<Record<string, ResourceOutput>> {
  const prefix = entry.toUpperCase();
  return kind === 'database'
    ? { [`${prefix}_URL`]: 'url', [`${prefix}_URL_POOLED`]: 'pooledUrl' }
    : {
        [`${prefix}_ENDPOINT`]: 'endpoint',
        [`${prefix}_BUCKET`]: 'bucket',
        [`${prefix}_ACCESS_KEY_ID`]: 'accessKeyId',
        [`${prefix}_SECRET_ACCESS_KEY`]: 'secretAccessKey',
      };
}

const ENTRY_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/** The provision id of the node that writes a Service's URL variable. */
const urlNodeId = (entry: string): string => `${entry}Url`;

/** The provision id of the node that writes a database's or bucket's variables. */
const resourceVariablesNodeId = (entry: string): string => `${entry}Variables`;

function templateNode(entry: string, options: ServiceOptions) {
  const build: CommandsBuildAdapter = {
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: COMMANDS_BUILD_TYPE,
    dir: options.dir ?? '.',
    build: options.build,
    start: options.start,
    ...(options.install !== undefined ? { install: options.install } : {}),
    ...(options.release !== undefined ? { release: options.release } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
  };
  return compute({ name: entry, deps: {}, build });
}

type TemplateEntry = ServiceTemplate | ResourceTemplate;

/**
 * The `composer` section of an app made of the Services, databases and buckets in `entries`,
 * deployed to Prisma Cloud. Each entry's key is its name, and the prefix of the project variables
 * it gives every Service: `API_URL` for a Service `api`, `DATABASE_URL` for a database `database`.
 */
export function simpleConfig(
  name: string,
  entries: Readonly<Record<string, TemplateEntry>>,
): PrismaAppConfig {
  const names = Object.keys(entries);
  if (!names.some((entry) => isServiceTemplate(entries[entry]))) {
    throw new Error(
      `simpleConfig("${name}") needs at least one Service, such as { api: service({ build, start }) }.`,
    );
  }
  const byVariable = new Map<string, string>();
  // Only a database entry may write the names Prisma Cloud uses for its own database.
  const claim = (variable: string, entry: string, database = false): void => {
    assertVariableName(
      variable,
      `simpleConfig(): the variable ${variable} of "${entry}"`,
      'API_URL',
      {
        templateVariable: database,
      },
    );
    const taken = byVariable.get(variable);
    if (taken !== undefined) {
      throw new Error(
        `simpleConfig("${name}"): entries "${taken}" and "${entry}" would both write ${variable}. Rename one of them.`,
      );
    }
    byVariable.set(variable, entry);
  };
  const nodeIdTaken = (entry: string, nodeId: string): void => {
    if (entries[nodeId] !== undefined) {
      throw new Error(
        `simpleConfig("${name}"): the entry "${nodeId}" takes the name Composer gives the variables of "${entry}". Rename one of them.`,
      );
    }
  };

  const planned = names.map((entry) => {
    const template = entries[entry];
    if (!ENTRY_NAME.test(entry)) {
      throw new Error(
        `simpleConfig("${name}"): the entry name "${entry}" can't be used. An entry name is a provision id, which takes only letters and digits, and it starts with a letter because its variables (API_URL for api) must.`,
      );
    }
    if (isServiceTemplate(template)) {
      nodeIdTaken(entry, urlNodeId(entry));
      const variable = urlVariableName(entry);
      claim(variable, entry);
      return {
        kind: 'service' as const,
        entry,
        port: template.options.port,
        node: templateNode(entry, template.options),
        url: urlVariable({ id: urlNodeId(entry), name: variable, service: entry }),
      };
    }
    const kind = resourceTemplateKind(template);
    if (kind === undefined) {
      throw new Error(
        `simpleConfig("${name}"): entry "${entry}" is not a template entry. Write it as service({ build, start }), prismaPostgres() or bucket().`,
      );
    }
    nodeIdTaken(entry, resourceVariablesNodeId(entry));
    const variables = resourceVariableNames(entry, kind);
    for (const variable of Object.keys(variables)) claim(variable, entry, kind === 'database');
    return {
      kind,
      entry,
      variables: resourceVariables({
        id: resourceVariablesNodeId(entry),
        resource: entry,
        variables,
      }),
    };
  });

  return {
    app: appRoot(name, ({ provision }) => {
      for (const planEntry of planned) {
        const { entry } = planEntry;
        if (planEntry.kind === 'service') {
          const { port } = planEntry;
          provision(planEntry.node, {
            id: entry,
            ...(port !== undefined ? { params: { port } } : {}),
          });
          provision(planEntry.url, { id: urlNodeId(entry) });
          continue;
        }
        if (planEntry.kind === 'database') provision(rawPostgres({ name: entry }), { id: entry });
        else provision(bucketResource({ name: entry }), { id: entry });
        provision(planEntry.variables, { id: resourceVariablesNodeId(entry) });
      }
    }),
    extensions: [prismaCloud()],
    state: prismaState(),
  };
}
