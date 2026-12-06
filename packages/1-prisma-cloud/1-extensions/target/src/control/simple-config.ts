import { appRoot, type EnvironmentFacts } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import { COMMANDS_BUILD_TYPE, type CommandsBuildAdapter } from '@internal/lowering/compute';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { bucket as bucketResource } from '../bucket.ts';
import { compute } from '../compute.ts';
import { PRISMA_CLOUD_EXTENSION_ID } from '../extension-id.ts';
import { isPlatformVariableNode, type PlatformVariableEntry } from '../platform-variable.ts';
import {
  type RawPostgresMigration,
  rawPostgres,
  rawPostgresMigrationProblem,
} from '../raw-postgres.ts';
import { type ResourceOutput, resourceVariables } from '../template-variables.ts';
import { urlVariable } from '../url-variable.ts';
import { assertVariableName } from '../variable-name.ts';
import { prismaCloud, prismaState } from './extension.ts';

export { variable } from '../platform-variable.ts';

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

/** One entry of `simpleConfig()`: a Service and the commands that build and start it. */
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

function requireId(factory: string, id: unknown, what: string): void {
  if (id !== undefined && (typeof id !== 'string' || !PROVISION_ID.test(id))) {
    throw new Error(
      `${factory} \`id\` "${String(id)}" can't be used. It is the ${what}'s provision id, which takes only letters and digits.`,
    );
  }
}

function refuseUnknownOptions(factory: string, options: object, names: ReadonlySet<string>): void {
  for (const name of Object.keys(options)) {
    if (!names.has(name)) {
      throw new Error(
        `${factory} has no option \`${name}\`. Its options are ${[...names].join(', ')}.`,
      );
    }
  }
}

/** A Service of `simpleConfig()`, built and started by the commands written here. */
export function service(options: ServiceOptions): ServiceTemplate {
  refuseUnknownOptions('service()', options, OPTION_NAMES);
  requireCommand(options, 'build');
  requireCommand(options, 'start');
  requireCommand(options, 'install');
  requireId('service()', options.id, 'Service');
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

/** A Prisma Postgres database of `simpleConfig()`, and how the deploy migrates it. */
export interface PrismaPostgresOptions extends RawPostgresMigration {
  /** The database's provision id, which makes its address. Defaults to the entry's key. */
  readonly id?: string;
}

/** An object storage bucket of `simpleConfig()`. */
export interface BucketOptions {
  /** The bucket's provision id, which makes its address. Defaults to the entry's key. */
  readonly id?: string;
}

/** One entry of `simpleConfig()`: a Prisma Postgres database or an object storage bucket. */
export type ResourceTemplate =
  | { readonly [RESOURCE_TEMPLATE]: 'database'; readonly options: PrismaPostgresOptions }
  | { readonly [RESOURCE_TEMPLATE]: 'bucket'; readonly options: BucketOptions };

const DATABASE_OPTION_NAMES: ReadonlySet<string> = new Set(['migrate', 'dir', 'id']);

/**
 * A Prisma Postgres database of `simpleConfig()`. Every Service gets its direct connection string
 * as `<KEY>_URL` and its pooled one as `<KEY>_URL_POOLED`: `DATABASE_URL` and
 * `DATABASE_URL_POOLED` for an entry keyed `database`. `migrate` runs on every deploy before any
 * Service's new Version, and sees the database as `DATABASE_URL` and `DATABASE_URL_POOLED`
 * whatever the entry's key. Each preview environment gets its own database.
 */
export function prismaPostgres(options: PrismaPostgresOptions = {}): ResourceTemplate {
  refuseUnknownOptions('prismaPostgres()', options, DATABASE_OPTION_NAMES);
  requireId('prismaPostgres()', options.id, 'database');
  const problem = rawPostgresMigrationProblem(options);
  if (problem !== undefined) throw new Error(`prismaPostgres(): ${problem}`);
  return Object.freeze({
    [RESOURCE_TEMPLATE]: 'database' as const,
    options: Object.freeze({ ...options }),
  });
}

const BUCKET_OPTION_NAMES: ReadonlySet<string> = new Set(['id']);

/**
 * An object storage bucket of `simpleConfig()`. Every Service gets its S3 endpoint, bucket name
 * and read-write key as `<KEY>_ENDPOINT`, `<KEY>_BUCKET`, `<KEY>_ACCESS_KEY_ID` and
 * `<KEY>_SECRET_ACCESS_KEY`. Each preview environment gets its own.
 */
export function bucket(options: BucketOptions = {}): ResourceTemplate {
  refuseUnknownOptions('bucket()', options, BUCKET_OPTION_NAMES);
  requireId('bucket()', options.id, 'bucket');
  return Object.freeze({
    [RESOURCE_TEMPLATE]: 'bucket' as const,
    options: Object.freeze({ ...options }),
  });
}

function isResourceTemplate(value: unknown): value is ResourceTemplate {
  if (typeof value !== 'object' || value === null || !(RESOURCE_TEMPLATE in value)) return false;
  const kind = value[RESOURCE_TEMPLATE];
  return kind === 'database' || kind === 'bucket';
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

/**
 * The input of a template Service: every variable the app declares, each required. The Service
 * reads them from its environment; declaring them as its input makes the deploy require them,
 * `prisma dev` give them to it, and a changed value redeploy it, as for a Service that reads one.
 */
function templateInput(names: readonly string[]): StandardSchemaV1<Record<string, unknown>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'prisma-composer-template',
      validate: (value) => {
        if (typeof value !== 'object' || value === null) {
          return { issues: [{ message: 'must be an object' }] };
        }
        const missing = names.filter((name) => !(name in value));
        if (missing.length === 0) return { value: { ...value } };
        return {
          issues: missing.map((name) => ({ message: `${name} must be present`, path: [name] })),
        };
      },
    },
  };
}

function templateNode(id: string, options: ServiceOptions, variables: readonly string[]) {
  const build: CommandsBuildAdapter = {
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: COMMANDS_BUILD_TYPE,
    dir: options.dir ?? '.',
    install: options.install,
    build: options.build,
    start: options.start,
    ...(options.port !== undefined ? { port: options.port } : {}),
  };
  return variables.length === 0
    ? compute({ name: id, deps: {}, build })
    : compute({ name: id, deps: {}, input: templateInput(variables), build });
}

/** One entry of `simpleConfig()`. */
export type TemplateEntry = ServiceTemplate | ResourceTemplate | PlatformVariableEntry;

/** The entries of `simpleConfig()`, by key. */
export type TemplateEntries = Readonly<Record<string, TemplateEntry>>;

/** What the function form of `simpleConfig()` receives: the facts of the environment, as an app body does. */
export interface TemplateContext {
  readonly environment: EnvironmentFacts;
}

interface PlannedEntry {
  readonly entry: string;
  readonly id: string;
  readonly owner: string;
  readonly variablesNodeId?: string;
  readonly variablesNodeOwner?: string;
}

function planEntries(name: string, entries: TemplateEntries) {
  const keys = Object.keys(entries);
  if (!keys.some((entry) => isServiceTemplate(entries[entry]))) {
    throw new Error(
      `simpleConfig("${name}") needs at least one Service, such as { api: service({ install, build, start }) }.`,
    );
  }
  const byVariable = new Map<string, string>();
  const claim = (variable: string, entry: string, database = false): void => {
    assertVariableName(
      variable,
      `simpleConfig(): the variable ${variable} of "${entry}"`,
      'API_URL',
      { templateVariable: database },
    );
    const taken = byVariable.get(variable);
    if (taken !== undefined) {
      throw new Error(
        `simpleConfig("${name}"): entries "${taken}" and "${entry}" would both write ${variable}. Rename one of them.`,
      );
    }
    byVariable.set(variable, entry);
  };
  const byId = new Map<string, string>();
  const claimId = (id: string, owner: string): void => {
    const taken = byId.get(id);
    if (taken !== undefined) {
      throw new Error(
        `simpleConfig("${name}"): ${taken} and ${owner} would both have the provision id "${id}". Change an entry's key or its \`id\`.`,
      );
    }
    byId.set(id, owner);
  };

  const services = [];
  const resources = [];
  const variables = [];
  const planned: PlannedEntry[] = [];
  for (const entry of keys) {
    const template = entries[entry];
    if (!ENTRY_NAME.test(entry)) {
      throw new Error(
        `simpleConfig("${name}"): the entry name "${entry}" can't be used. An entry name takes only letters and digits, because it is a provision id unless the entry sets \`id\`, and it starts with a letter because its variables (API_URL for api) must.`,
      );
    }
    if (isServiceTemplate(template)) {
      const variable = urlVariableName(entry);
      claim(variable, entry);
      const id = template.options.id ?? entry;
      services.push({ entry, id, options: template.options, variable });
      planned.push({
        entry,
        id,
        owner: `the Service of entry "${entry}"`,
        variablesNodeId: urlNodeId(entry),
        variablesNodeOwner: `the node that writes the URL variable of entry "${entry}"`,
      });
    } else if (isResourceTemplate(template)) {
      const kind = template[RESOURCE_TEMPLATE];
      const names = resourceVariableNames(entry, kind);
      for (const variable of Object.keys(names)) claim(variable, entry, kind === 'database');
      const id = template.options.id ?? entry;
      resources.push({ entry, id, template, names });
      planned.push({
        entry,
        id,
        owner: `the ${kind} of entry "${entry}"`,
        variablesNodeId: resourceVariablesNodeId(entry),
        variablesNodeOwner: `the node that writes the variables of entry "${entry}"`,
      });
    } else if (isPlatformVariableNode(template)) {
      const variable = template.props['name'];
      if (typeof variable !== 'string') {
        throw new Error(`simpleConfig("${name}"): the variable of entry "${entry}" has no name.`);
      }
      const taken = byVariable.get(variable);
      if (taken !== undefined) {
        throw new Error(
          `simpleConfig("${name}"): entries "${taken}" and "${entry}" would both write ${variable}. Rename one of them.`,
        );
      }
      byVariable.set(variable, entry);
      variables.push({ entry, node: template, variable });
      planned.push({ entry, id: entry, owner: `the variable of entry "${entry}"` });
    } else {
      throw new Error(
        `simpleConfig("${name}"): entry "${entry}" is not a template entry. Write it as service({ install, build, start }), prismaPostgres(), bucket(), variable() or variable.secret().`,
      );
    }
  }
  for (const { id, owner } of planned) claimId(id, owner);
  for (const { variablesNodeId, variablesNodeOwner } of planned) {
    if (variablesNodeId !== undefined && variablesNodeOwner !== undefined) {
      claimId(variablesNodeId, variablesNodeOwner);
    }
  }
  return { services, resources, variables };
}

/**
 * The `composer` section of an app made of the Services, databases, buckets and variables in
 * `entries`, deployed to Prisma Cloud. An entry's key is its provision id unless it sets `id`,
 * and the prefix of the project variables it gives every Service: `API_URL` for a Service `api`,
 * `DATABASE_URL` for a database `database`. Every Service also reads every declared variable.
 * `entries` may be a function of the environment, so a value can be computed with `resolve()`.
 */
export function simpleConfig(
  name: string,
  entries: TemplateEntries | ((context: TemplateContext) => TemplateEntries),
): PrismaAppConfig {
  const eager = typeof entries === 'function' ? undefined : planEntries(name, entries);
  return {
    app: appRoot(name, ({ environment, provision }) => {
      const plan =
        eager ?? planEntries(name, typeof entries === 'function' ? entries({ environment }) : {});
      const values = Object.fromEntries(
        plan.variables.map(({ entry, node, variable }) => [
          variable,
          provision(node, { id: entry }),
        ]),
      );
      const declared = Object.keys(values);
      for (const { entry, id, template, names } of plan.resources) {
        if (template[RESOURCE_TEMPLATE] === 'database') {
          const { migrate, dir } = template.options;
          provision(
            rawPostgres({
              name: id,
              ...(migrate !== undefined ? { migrate } : {}),
              ...(dir !== undefined ? { dir } : {}),
            }),
            { id },
          );
        } else {
          provision(bucketResource({ name: id }), { id });
        }
        provision(
          resourceVariables({ id: resourceVariablesNodeId(entry), resource: id, variables: names }),
          { id: resourceVariablesNodeId(entry) },
        );
      }
      for (const { entry, id, options, variable } of plan.services) {
        const { port } = options;
        provision(templateNode(id, options, declared), {
          id,
          ...(declared.length > 0 ? { input: values } : {}),
          ...(port !== undefined ? { params: { port } } : {}),
        });
        provision(urlVariable({ id: urlNodeId(entry), name: variable, service: id }), {
          id: urlNodeId(entry),
        });
      }
    }),
    extensions: [prismaCloud()],
    state: prismaState(),
  };
}
