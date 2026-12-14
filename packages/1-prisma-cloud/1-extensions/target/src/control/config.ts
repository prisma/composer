import { appRoot, type EnvironmentFacts, type Value, type ValueResourceNode } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import { COMMANDS_BUILD_TYPE, type CommandsBuildAdapter } from '@internal/lowering/compute';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '@standard-schema/spec';
import { bucket as bucketResource } from '../bucket.ts';
import { compute } from '../compute.ts';
import { PRISMA_CLOUD_EXTENSION_ID } from '../extension-id.ts';
import {
  isPlatformVariableNode,
  type PlainVariableValue,
  type PlatformVariableEntry,
  variable as platformVariable,
  type SecretVariableValue,
} from '../platform-variable.ts';
import { rawPostgresMigrationProblem, rawPostgresNode } from '../raw-postgres.ts';
import { type ResourceOutput, resourceVariables } from '../template-variables.ts';
import { urlVariable } from '../url-variable.ts';
import { assertVariableName } from '../variable-name.ts';
import { prismaCloud, prismaState } from './extension.ts';

const VARIABLE_TEMPLATE: unique symbol = Symbol.for('prisma:prisma-cloud-variable-template');

/** A variable entry of `config()` without a name. It declares the variable named after its key. */
export interface VariableTemplate {
  readonly [VARIABLE_TEMPLATE]: (name: string) => PlatformVariableEntry;
}

function isVariableTemplate(value: unknown): value is VariableTemplate {
  return typeof value === 'object' && value !== null && VARIABLE_TEMPLATE in value;
}

function plainVariable(): VariableTemplate;
function plainVariable(options: {
  readonly name: string;
}): ValueResourceNode<PlainVariableValue<string>>;
function plainVariable<S extends StandardJSONSchemaV1>(options: {
  readonly name: string;
  readonly schema: S;
}): ValueResourceNode<PlainVariableValue<StandardJSONSchemaV1.InferOutput<S>>>;
function plainVariable(options?: {
  readonly name: string;
  readonly schema?: StandardJSONSchemaV1;
}): VariableTemplate | PlatformVariableEntry {
  if (options === undefined) {
    return Object.freeze({ [VARIABLE_TEMPLATE]: (name: string) => platformVariable({ name }) });
  }
  return platformVariable(options);
}

function secretVariable(): VariableTemplate;
function secretVariable(options: { readonly name: string }): ValueResourceNode<SecretVariableValue>;
function secretVariable(options?: {
  readonly name: string;
}): VariableTemplate | PlatformVariableEntry {
  if (options === undefined) {
    return Object.freeze({
      [VARIABLE_TEMPLATE]: (name: string) => platformVariable.secret({ name }),
    });
  }
  return platformVariable.secret(options);
}

/**
 * Declares a variable whose value is set on the platform. Without `name`, it is an entry of
 * `config()` and its name is the entry's key in upper case: `greeting` → `GREETING`. With `name`,
 * it is the platform variable node an `appRoot()` body provisions, and `config()` takes it too.
 */
export const variable: typeof plainVariable & { readonly secret: typeof secretVariable } =
  Object.assign(plainVariable, { secret: secretVariable });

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

/** A Service of `config()`, built and started by the commands written here. */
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

/** What a value of `config()` that differs per environment receives, as an app body does. */
export interface TemplateContext {
  readonly environment: EnvironmentFacts;
}

/** A Prisma Postgres database of `config()`. `dir` is relative to prisma.config.ts. */
export interface PrismaPostgresOptions {
  /** Runs before any Service's new Version, with this database as `DATABASE_URL`; must be safe to repeat. A function computes it per environment with `resolve()`. */
  readonly migrate?: string | ((context: TemplateContext) => string | Value<string>);
  /** The folder `migrate` runs in. */
  readonly dir?: string;
  /** The database's provision id, which makes its address. Defaults to the entry's key. */
  readonly id?: string;
}

/** An object storage bucket of `config()`. */
export interface BucketOptions {
  /** The bucket's provision id, which makes its address. Defaults to the entry's key. */
  readonly id?: string;
}

/** One entry of `config()`: a Prisma Postgres database or an object storage bucket. */
export type ResourceTemplate =
  | { readonly [RESOURCE_TEMPLATE]: 'database'; readonly options: PrismaPostgresOptions }
  | { readonly [RESOURCE_TEMPLATE]: 'bucket'; readonly options: BucketOptions };

const DATABASE_OPTION_NAMES: ReadonlySet<string> = new Set(['migrate', 'dir', 'id']);

/** A Prisma Postgres database of `config()`; every Service reads `<KEY>_URL` and `<KEY>_URL_POOLED`. */
export function prismaPostgres(options: PrismaPostgresOptions = {}): ResourceTemplate {
  refuseUnknownOptions('prismaPostgres()', options, DATABASE_OPTION_NAMES);
  requireId('prismaPostgres()', options.id, 'database');
  const { migrate, dir } = options;
  if (typeof migrate !== 'function') {
    const problem = rawPostgresMigrationProblem({
      ...(migrate !== undefined ? { migrate } : {}),
      ...(dir !== undefined ? { dir } : {}),
    });
    if (problem !== undefined) {
      throw new Error(`prismaPostgres(): ${problem}`);
    }
  }
  return Object.freeze({
    [RESOURCE_TEMPLATE]: 'database' as const,
    options: Object.freeze({ ...options }),
  });
}

const BUCKET_OPTION_NAMES: ReadonlySet<string> = new Set(['id']);

/** A bucket of `config()`; every Service reads `<KEY>_ENDPOINT`, `<KEY>_BUCKET`, `<KEY>_ACCESS_KEY_ID` and `<KEY>_SECRET_ACCESS_KEY`. */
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
        [`${prefix}_ENDPOINT`]: 'url',
        [`${prefix}_BUCKET`]: 'bucket',
        [`${prefix}_ACCESS_KEY_ID`]: 'accessKeyId',
        [`${prefix}_SECRET_ACCESS_KEY`]: 'secretAccessKey',
      };
}

const ENTRY_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/** The provision id of the node that writes a Service's URL variable. Lower case, like the variable ignores case, so a key that changes only its case keeps the node and its rows. */
const urlNodeId = (entry: string): string => `${entry.toLowerCase()}Url`;

/** The provision id of the node that writes a database's or bucket's variables. Lower case for the same reason. */
const resourceVariablesNodeId = (entry: string): string => `${entry.toLowerCase()}Variables`;

/** Every declared variable, required, so ADR-0064 treats a template Service as a reader of each. */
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

/** One entry of `config()`. */
export type TemplateEntry =
  | ServiceTemplate
  | ResourceTemplate
  | VariableTemplate
  | PlatformVariableEntry;

/** The entries of `config()`, by key. */
export type TemplateEntries = Readonly<Record<string, TemplateEntry>>;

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
      `config("${name}") needs at least one Service, such as { api: service({ install, build, start }) }.`,
    );
  }
  const byVariable = new Map<string, string>();
  const claim = (variable: string, entry: string, database = false): void => {
    assertVariableName(variable, `config(): the variable ${variable} of "${entry}"`, 'API_URL', {
      mayBeDatabaseUrl: database,
    });
    const taken = byVariable.get(variable);
    if (taken !== undefined) {
      throw new Error(
        `config("${name}"): entries "${taken}" and "${entry}" would both write ${variable}. Rename one of them.`,
      );
    }
    byVariable.set(variable, entry);
  };
  const byId = new Map<string, string>();
  const claimId = (id: string, owner: string): void => {
    const taken = byId.get(id);
    if (taken !== undefined) {
      throw new Error(
        `config("${name}"): ${taken} and ${owner} would both have the provision id "${id}". Change an entry's key or its \`id\`.`,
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
        `config("${name}"): the entry name "${entry}" can't be used. An entry name takes only letters and digits, because it is a provision id unless the entry sets \`id\`, and it starts with a letter because its variables (API_URL for api) must.`,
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
    } else if (isVariableTemplate(template) || isPlatformVariableNode(template)) {
      const variable = isVariableTemplate(template) ? entry.toUpperCase() : template.props['name'];
      if (typeof variable !== 'string') {
        throw new Error(`config("${name}"): the variable of entry "${entry}" has no name.`);
      }
      claim(variable, entry);
      const node = isVariableTemplate(template) ? template[VARIABLE_TEMPLATE](variable) : template;
      variables.push({ entry, node, variable });
      planned.push({ entry, id: entry, owner: `the variable of entry "${entry}"` });
    } else {
      throw new Error(
        `config("${name}"): entry "${entry}" is not a template entry. Write it as service({ install, build, start }), prismaPostgres(), bucket(), variable() or variable.secret(), imported from @prisma/composer-prisma-cloud/control. The functions of the same name that @prisma/composer and @prisma/composer-prisma-cloud export declare nodes in code.`,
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
 * The `deploy` section of an app made of the Services, databases, buckets and variables in
 * `entries`, deployed to Prisma Cloud. An entry's key is its provision id unless it sets `id`,
 * and the prefix of the project variables it gives every Service: `API_URL` for a Service `api`,
 * `DATABASE_URL` for a database `database`. Every Service also reads every declared variable.
 * A database's `migrate` may be a function of the environment, computed with `resolve()`.
 */
export function config(name: string, entries: TemplateEntries): PrismaAppConfig {
  const plan = planEntries(name, entries);
  return {
    app: appRoot(name, ({ environment, provision }) => {
      const values = Object.fromEntries(
        plan.variables.map(({ entry, node, variable }) => [
          variable,
          provision(node, { id: entry }),
        ]),
      );
      const declared = Object.keys(values);
      for (const { entry, id, template, names } of plan.resources) {
        if (template[RESOURCE_TEMPLATE] === 'database') {
          const { dir } = template.options;
          const migrate =
            typeof template.options.migrate === 'function'
              ? template.options.migrate({ environment })
              : template.options.migrate;
          const migration = {
            ...(migrate !== undefined ? { migrate } : {}),
            ...(dir !== undefined ? { dir } : {}),
          };
          const problem = rawPostgresMigrationProblem(migration);
          if (problem !== undefined) {
            throw new Error(`prismaPostgres() of entry "${entry}": ${problem}`);
          }
          provision(rawPostgresNode(id, migration), { id });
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
