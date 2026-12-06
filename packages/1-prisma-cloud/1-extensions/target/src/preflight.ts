import type { Graph, ServiceNode } from '@internal/core';
import { inputManifest } from '@internal/core';
import type {
  PlatformVariableReader,
  PreflightInput,
  UnsetPlatformVariable,
} from '@internal/core/config';
import { blindCast } from '@internal/foundation/casts';
import {
  composerClientOf,
  drivePagesAsync,
  fromEnv,
  type ManagementApiClient,
  ManagementClient,
  managementClientLayer,
} from '@internal/lowering';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { prismaCloudContainerOf } from './container.ts';
import type { DeployPreflightPayload } from './control/preflight-payload.ts';
import { type EnvKeyClash, findEnvKeyClashes } from './env-key-clash.ts';
import { mapWithConcurrency } from './map-with-concurrency.ts';
import { addReader, missingVariableNames, missingVariablesText } from './missing-variables-text.ts';
import { resolveOrmConfig } from './orm-config.ts';
import { isPostgresResourceNode, requiredPackHeadOf } from './orm-postgres.ts';
import { inputVariableNames, unreadVariables } from './preflight-names.ts';
import { checkPublicUrls } from './public-url.ts';
import { checkRequirements, type MissingVariables } from './required-variables.ts';
import {
  type TemplateVariable,
  templateVariableMarkerKey,
  templateVariables,
} from './template-variables.ts';

type EnvClass = 'production' | 'preview';

/** production for the environment `production`; preview for any other — matching how the pack writes config rows. */
const classFor = (branchId: string | undefined): EnvClass =>
  branchId === undefined ? 'production' : 'preview';

/** The fields of one env-var list page that preflight consumes (metadata only; values are write-only). */
interface EnvVarListPage {
  readonly data: readonly {
    readonly branchId: string | null;
    readonly updatedAt: string;
    readonly isManagedBySystem?: boolean;
  }[];
  readonly pagination: { readonly nextCursor: string | null; readonly hasMore: boolean };
}
interface EnvVarListResult {
  readonly data?: EnvVarListPage;
  readonly error?: unknown;
}

/**
 * One page of the env-var list. The query is `blindCast` to `never` because
 * openapi-fetch types this path's query as `never` (an SDK path/operation
 * mismatch); that same workaround defeats the client's response-type inference,
 * so the result is projected to the small shape we actually read.
 */
async function listEnvVars(
  client: ManagementApiClient,
  query: { projectId: string; class: EnvClass; key: string; cursor?: string },
): Promise<EnvVarListResult> {
  const res = await client.GET('/v1/environment-variables', {
    params: {
      query: blindCast<
        never,
        'openapi-fetch types this list query as never; the endpoint accepts projectId/class/key/cursor'
      >(query),
    },
  });
  return blindCast<
    EnvVarListResult,
    'project the SDK list response to the fields preflight reads; the query-never workaround defeats response inference'
  >(res);
}

interface ResolvedRow {
  readonly updatedAt?: string;
  readonly managedBySystem: boolean;
}

const LIST_CONCURRENCY = 8;

async function readPlatformVariable(
  client: ManagementApiClient,
  projectId: string,
  branchId: string | undefined,
  key: string,
): Promise<ResolvedRow | undefined> {
  const cls = classFor(branchId);
  let classRow: string | undefined;
  let branchRow: string | undefined;
  let managedBySystem = false;
  await drivePagesAsync(
    `environment variables named "${key}"`,
    async (cursor) => {
      const res = await listEnvVars(
        client,
        cursor === undefined
          ? { projectId, class: cls, key }
          : { projectId, class: cls, key, cursor },
      );
      if (res.error !== undefined) throw listFailedError(key, res.error);
      return res.data ?? { data: [], pagination: { nextCursor: null, hasMore: false } };
    },
    (data) => {
      for (const row of data) {
        if (row.branchId === null) classRow = row.updatedAt;
        else if (branchId !== undefined && row.branchId === branchId) branchRow = row.updatedAt;
        else continue;
        managedBySystem ||= row.isManagedBySystem === true;
      }
      return false;
    },
  );
  const updatedAt = branchRow ?? classRow;
  if (updatedAt === undefined) return undefined;
  return { updatedAt, managedBySystem };
}

/** Whether `key` has a row in the scope Composer writes its own rows to: production, or the environment's branch. */
async function composerRowExists(
  client: ManagementApiClient,
  projectId: string,
  branchId: string | undefined,
  key: string,
): Promise<boolean> {
  const cls = classFor(branchId);
  let exists = false;
  await drivePagesAsync(
    `environment variables named "${key}"`,
    async (cursor) => {
      const res = await listEnvVars(
        client,
        cursor === undefined
          ? { projectId, class: cls, key }
          : { projectId, class: cls, key, cursor },
      );
      if (res.error !== undefined) throw listFailedError(key, res.error);
      return res.data ?? { data: [], pagination: { nextCursor: null, hasMore: false } };
    },
    (data) => {
      exists ||= data.some((row) => row.branchId === (branchId ?? null));
      return exists;
    },
  );
  return exists;
}

/**
 * A clash blocks the deploy while the old owner's row still holds the key and has not moved to
 * its new key yet. Before the move, the deploy would fail on that key partway through; after it,
 * the key belongs to the new owner, and a new environment has neither row. The old owner's new key can
 * itself be a third node's old key (`shop.x`, `shop.shop.x`, `shop.shop.shop.x`); a row there
 * counts as moved only when that clash is not pending, so a whole chain is reported at once.
 * Along a chain every key is longer than the one before, so the walk ends.
 */
async function pendingEnvKeyClashes(
  client: ManagementApiClient,
  projectId: string,
  branchId: string | undefined,
  clashes: readonly EnvKeyClash[],
): Promise<readonly EnvKeyClash[]> {
  const byKey = new Map(clashes.map((clash) => [clash.key, clash]));
  const exists = new Map<string, Promise<boolean>>();
  const rowExists = (key: string) => {
    const known = exists.get(key);
    if (known !== undefined) return known;
    const found = composerRowExists(client, projectId, branchId, key);
    exists.set(key, found);
    return found;
  };
  const isPending = async (clash: EnvKeyClash): Promise<boolean> =>
    (await rowExists(clash.key)) && !(await hasMoved(clash.oldOwnerNewKey));
  const hasMoved = async (key: string): Promise<boolean> => {
    if (!(await rowExists(key))) return false;
    const next = byKey.get(key);
    return next === undefined || !(await isPending(next));
  };
  const pending: EnvKeyClash[] = [];
  for (const clash of clashes) {
    if (await isPending(clash)) pending.push(clash);
  }
  return pending;
}

/** A template variable that already holds a value Composer did not write: a row with its name and no marker row. `platform` when Prisma Cloud wrote it and manages it itself. */
interface ForeignVariable {
  readonly variable: TemplateVariable;
  readonly platform: boolean;
}

async function foreignTemplateVariables(
  client: ManagementApiClient,
  projectId: string,
  branchId: string | undefined,
  published: readonly TemplateVariable[],
): Promise<readonly ForeignVariable[]> {
  const found = await mapWithConcurrency(
    published,
    LIST_CONCURRENCY,
    async (variable): Promise<ForeignVariable | undefined> => {
      const row = await readPlatformVariable(client, projectId, branchId, variable.name);
      if (row === undefined) return undefined;
      if (row.managedBySystem) return { variable, platform: true };
      const marked = await composerRowExists(
        client,
        projectId,
        branchId,
        templateVariableMarkerKey(variable.name),
      );
      return marked ? undefined : { variable, platform: false };
    },
  );
  return found.filter((entry) => entry !== undefined);
}

/** The preflight input typed against this extension's own client — the concrete form of the framework's erased `PreflightInput<unknown>`. */
export type PrismaCloudPreflightInput = PreflightInput<ManagementApiClient>;

// ——— Preflight errors (centralized; ADR-0029). Values are never logged. ———

const tokenRequiredError = (): Error =>
  new Error('environment variable PRISMA_SERVICE_TOKEN is required for deploy preflight.');

const listFailedError = (key: string, error: unknown): Error =>
  new Error(
    `deploy preflight: Prisma Management API error listing "${key}": ${JSON.stringify(error)}.`,
  );

/** `value` as one POSIX shell word: single-quoted, each embedded `'` written as `'\''`. */
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

function setCommands(
  name: string,
  projectId: string,
  branchId: string | undefined,
  environment: string,
): readonly string[] {
  const add = `prisma project env add ${shellQuote(`${name}=<value>`)} --project ${shellQuote(projectId)}`;
  return branchId === undefined
    ? [`${add} --role production`]
    : [`${add} --role preview`, `${add} --branch ${shellQuote(environment)}`];
}

function requiredError(
  required: readonly MissingVariables[],
  readers: ReadonlyMap<string, readonly PlatformVariableReader[]>,
  commandsFor: (name: string) => readonly string[],
): Error {
  const names = missingVariableNames(required);
  const commands = names.flatMap(commandsFor).map((command) => `  - ${command}`);
  return new Error(
    `Deploy failed. ${missingVariablesText(required, readers)}\n\n` +
      `Set ${names.length === 1 ? 'it' : 'them'} on the platform, then deploy again:\n` +
      commands.join('\n'),
  );
}

const managedBySystemError = (names: readonly string[]): Error =>
  new Error(
    `Deploy failed. ${names.map((name) => `"${name}"`).join(', ')} ${names.length === 1 ? 'is a platform variable' : 'are platform variables'} that Prisma Cloud manages itself, so the app cannot read ${names.length === 1 ? 'it' : 'them'} as its own. Rename ${names.length === 1 ? 'it' : 'them'} in the app.`,
  );

const invalidInputError = (serviceAddress: string, message: string): Error =>
  new Error(`invalid input for service "${serviceAddress}": ${message}`);

function envKeyClashError(
  clashes: readonly EnvKeyClash[],
  projectId: string,
  branchId: string | undefined,
  environment: string,
): Error {
  const scopeFlag =
    branchId === undefined ? '--role production' : `--branch ${shellQuote(environment)}`;
  const lines = clashes.map(
    (c) =>
      `  - ${c.key} belongs to "${c.oldOwner}" from the previous Composer release. ` +
      `This release writes it for "${c.newOwner}", and moves "${c.oldOwner}"'s value to ${c.oldOwnerNewKey}.`,
  );
  const commands = clashes.map(
    (c) =>
      `      prisma project env delete ${shellQuote(c.key)} --project ${shellQuote(projectId)} ${scopeFlag}`,
  );
  return new Error(
    "Deploy failed before any resource was created, changed or deleted; the branch's application " +
      'topology has already been replaced and the build recorded. Moving to addresses that start with the app name ' +
      "gives these environment variables a new owner, but each still holds its old owner's value:\n" +
      `${lines.join('\n')}\n\n` +
      'Delete each one, then deploy again. The deploy writes every value under its new key, so ' +
      'nothing is lost; the running deployments keep their own copy until then.\n' +
      `${commands.join('\n')}\n` +
      'Or delete it in the Prisma Console: open the project, go to Environment variables, and ' +
      `delete it under ${branchId === undefined ? 'Production' : `the branch "${environment}"`}.`,
  );
}

function deleteCommands(
  name: string,
  projectId: string,
  branchId: string | undefined,
  environment: string,
): string[] {
  const remove = `prisma project env delete ${shellQuote(name)} --project ${shellQuote(projectId)}`;
  return branchId === undefined
    ? [`${remove} --role production`]
    : [`${remove} --role preview`, `${remove} --branch ${shellQuote(environment)}`];
}

/** What a template variable holds, for a refusal to name. */
function heldBy({ name, source, output }: TemplateVariable): string {
  if (output === 'endpoint-url') return `${name}: the service "${source}" writes its URL there.`;
  return `${name}: Composer writes the ${output} of "${source}" there.`;
}

function variableTakenError(
  taken: readonly TemplateVariable[],
  projectId: string,
  branchId: string | undefined,
  environment: string,
): Error {
  const lines = taken.map((variable) => `  - ${heldBy(variable)}`);
  const commands = taken.flatMap(({ name }) =>
    deleteCommands(name, projectId, branchId, environment),
  );
  const placeholder = taken.some(
    ({ name }) => name === 'DATABASE_URL' || name === 'DATABASE_URL_POOLED',
  )
    ? 'Composer releases before this one wrote "-" to DATABASE_URL and DATABASE_URL_POOLED on every project. If that is what yours holds, delete it.\n'
    : '';
  return new Error(
    'Deploy failed before any resource was created, changed or deleted. ' +
      `The project already has ${taken.length === 1 ? 'a variable' : 'variables'} that Composer did not write, ` +
      'under a name this app writes:\n' +
      `${lines.join('\n')}\n\n` +
      placeholder +
      'Rename your variable, or delete it, then deploy again. To delete it:\n' +
      `${commands.map((command) => `  - ${command}`).join('\n')}\n` +
      "Or rename the entry's key in prisma.config.ts, whose upper case starts its variables, and set its `id` to the old key so the entry keeps its Service, database or bucket.",
  );
}

function defaultDatabaseError(): Error {
  return new Error(
    'Deploy failed before any resource was created, changed or deleted. ' +
      'This project has a default database: Prisma Cloud created it with the project, in the Prisma Console or through the Management API. ' +
      'An app written with simpleConfig() cannot yet list a default database in prisma.config.ts, so it cannot deploy into this project. ' +
      'Composer will not work around it, because every way to do so would change the URLs of your Services or leave the data in that database behind. ' +
      "This becomes possible when Prisma Cloud lets a config list a project's default database.",
  );
}

interface ProjectDatabase {
  readonly isDefault: boolean;
}

interface DatabaseListResult {
  readonly data?: {
    readonly data: readonly ProjectDatabase[];
    readonly pagination: { readonly nextCursor: string | null; readonly hasMore: boolean };
  };
  readonly error?: unknown;
}

/** Whether the project has a default database, the one Prisma Cloud creates with a project made in the Console or through the Management API. */
async function hasDefaultDatabase(
  client: ManagementApiClient,
  projectId: string,
): Promise<boolean> {
  let found = false;
  await drivePagesAsync(
    `the databases of project "${projectId}"`,
    async (cursor) => {
      const res = blindCast<
        DatabaseListResult,
        'project the SDK list response to the one field preflight reads'
      >(
        await client.GET('/v1/projects/{projectId}/databases', {
          params: { path: { projectId }, query: cursor === undefined ? {} : { cursor } },
        }),
      );
      if (res.error !== undefined) {
        throw new Error(
          `Deploy failed before any resource was created, changed or deleted: listing the databases of project "${projectId}" failed: ${JSON.stringify(res.error)}`,
        );
      }
      return res.data ?? { data: [], pagination: { nextCursor: null, hasMore: false } };
    },
    (data) => {
      found = data.some((database) => database.isDefault);
      return found;
    },
  );
  return found;
}

function composerWroteVariableError(
  names: readonly string[],
  projectId: string,
  branchId: string | undefined,
  environment: string,
): Error {
  const commands = names.flatMap((name) => [
    ...deleteCommands(name, projectId, branchId, environment),
    ...deleteCommands(templateVariableMarkerKey(name), projectId, branchId, environment),
  ]);
  return new Error(
    'Deploy failed before any resource was created, changed or deleted. ' +
      `This app reads ${names.join(', ')} as a platform variable, but Composer wrote ${names.length === 1 ? 'that variable' : 'those variables'} ` +
      'for a template Service that this app no longer has, so this deploy would delete ' +
      `${names.length === 1 ? 'it' : 'them'} and the service would start without ${names.length === 1 ? 'it' : 'them'}.\n\n` +
      'Deploy once without reading the variable, so that Composer removes its own rows, then set your own value. ' +
      'Or delete both rows now, set your own value, and deploy again:\n' +
      `${commands.map((command) => `  - ${command}`).join('\n')}`,
  );
}

async function managementClient(): Promise<ManagementApiClient> {
  if ((process.env['PRISMA_SERVICE_TOKEN'] ?? '').length === 0) throw tokenRequiredError();
  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* ManagementClient;
    }).pipe(Effect.provide(managementClientLayer().pipe(Layer.provide(fromEnv())))),
  );
}

function serviceNodeAt(graph: Graph, address: string): ServiceNode {
  const found = graph.nodes.find((entry) => entry.id === address)?.node;
  if (found?.kind !== 'service') {
    throw new Error(`deploy preflight: no service node at address "${address}".`);
  }
  return found;
}

export async function runPreflight(
  input: PrismaCloudPreflightInput,
  deps?: { readonly client?: ManagementApiClient },
): Promise<DeployPreflightPayload> {
  checkPublicUrls(input.graph);
  const { projectId, branchId } = prismaCloudContainerOf(input.container);

  const services = inputManifest(input.graph).map(({ serviceAddress, binding }) => ({
    serviceAddress,
    binding,
    names: inputVariableNames(binding, serviceAddress).map((variable) => variable.name),
  }));
  const unread = unreadVariables(input.graph).map(({ name, node }) => ({
    name,
    reader: { kind: 'unread', node } as const,
  }));
  const names = [
    ...new Set([...services.flatMap((service) => service.names), ...unread.map((use) => use.name)]),
  ];
  const clashes = findEnvKeyClashes(input.graph);
  const published = templateVariables(input.graph);
  if (names.length === 0 && clashes.length === 0 && published.length === 0) {
    input.report?.({ checked: 0, unset: [] });
    return { updatedAt: new Map() };
  }

  const client = composerClientOf(input.credentials) ?? deps?.client ?? (await managementClient());
  const pending = await pendingEnvKeyClashes(client, projectId, branchId, clashes);
  if (pending.length > 0) throw envKeyClashError(pending, projectId, branchId, input.environment);
  if (published.length > 0 && (await hasDefaultDatabase(client, projectId))) {
    throw defaultDatabaseError();
  }
  const foreign = await foreignTemplateVariables(client, projectId, branchId, published);
  if (foreign.some(({ platform }) => platform)) throw defaultDatabaseError();
  if (foreign.length > 0) {
    throw variableTakenError(
      foreign.map(({ variable }) => variable),
      projectId,
      branchId,
      input.environment,
    );
  }

  const rows = await mapWithConcurrency(names, LIST_CONCURRENCY, (name) =>
    readPlatformVariable(client, projectId, branchId, name),
  );
  const updatedAt = new Map<string, string>();
  const unset = new Set<string>();
  const managedBySystem: string[] = [];
  names.forEach((name, index) => {
    const row = rows[index];
    if (row?.updatedAt === undefined) {
      unset.add(name);
      return;
    }
    updatedAt.set(name, row.updatedAt);
    if (row.managedBySystem) managedBySystem.push(name);
  });
  if (managedBySystem.length > 0) throw managedBySystemError(managedBySystem);
  const publishedNames = new Set(published.map((variable) => variable.name));
  const setByComposer = await mapWithConcurrency(
    names.filter((name) => updatedAt.has(name) && !publishedNames.has(name)),
    LIST_CONCURRENCY,
    async (name) =>
      (await composerRowExists(client, projectId, branchId, templateVariableMarkerKey(name)))
        ? [name]
        : [],
  );
  const leftByTemplate = setByComposer.flat();
  if (leftByTemplate.length > 0) {
    throw composerWroteVariableError(leftByTemplate, projectId, branchId, input.environment);
  }
  if (unset.size === 0) {
    input.report?.({ checked: names.length, unset: [] });
    return { updatedAt };
  }

  const readers = new Map<string, PlatformVariableReader[]>();
  const required: MissingVariables[] = [];
  for (const { serviceAddress, binding, names: serviceNames } of services) {
    const unsetHere = serviceNames.filter((name) => unset.has(name));
    if (unsetHere.length === 0) continue;
    const node = serviceNodeAt(input.graph, serviceAddress);
    const decided = checkRequirements(node, serviceAddress, binding, unsetHere);
    if (decided.kind === 'invalid') throw invalidInputError(serviceAddress, decided.message);
    for (const marker of decided.markers) {
      if (!unset.has(marker.name)) continue;
      addReader(readers, marker.name, {
        kind: 'field',
        service: serviceAddress,
        path: marker.path,
      });
    }
    required.push(...decided.missing);
  }
  for (const use of unread) {
    if (unset.has(use.name)) addReader(readers, use.name, use.reader);
  }

  const commandsFor = (name: string) => setCommands(name, projectId, branchId, input.environment);
  if (required.length > 0) throw requiredError(required, readers, commandsFor);
  const findings: UnsetPlatformVariable[] = [...unset].sort().map((name) => ({
    name,
    readers: readers.get(name) ?? [],
    commands: commandsFor(name),
  }));
  input.report?.({ checked: names.length, unset: findings });
  return { updatedAt };
}

/**
 * The extension-pack half of the deploy preflight: every dependency edge
 * whose required contract carries a `requiredPackHead` must be wired to a
 * `postgres` resource whose `prisma.config.ts` lists that pack at the
 * required head hash. Enforced HERE — at deploy time, before the migration
 * step constructs — because wireability (`dataContract().satisfies`)
 * deliberately says yes to every required pack head (the authoring-side
 * contract value cannot see the resource's config), and boot time would be
 * too late: the service would be down after a green deploy. Invoked from the
 * `postgres` descriptor's lowering, beside the migration-step
 * construction.
 */
export async function runPackPreflight(graph: Graph): Promise<void> {
  for (const edge of graph.edges) {
    if (edge.kind !== 'dependency') continue;
    const consumer = graph.nodes.find((n) => n.id === edge.to)?.node;
    if (consumer === undefined || consumer.kind !== 'service') continue;
    const slot = consumer.inputs[edge.input];
    if (slot === undefined) continue;
    const requirement = requiredPackHeadOf(slot.required);
    if (requirement === undefined) continue;

    const node = graph.nodes.find((n) => n.id === edge.from)?.node;
    const provider =
      node !== undefined &&
      (node.kind === 'resource' || node.kind === 'service') &&
      isPostgresResourceNode(node)
        ? node
        : undefined;
    if (provider === undefined) {
      throw new Error(
        `service "${edge.to}" requires extension pack "${requirement.packId}", which only a ` +
          'postgres resource can carry.',
      );
    }

    const { extensionPacks } = await resolveOrmConfig(provider.config);
    const pack = extensionPacks.find((p) => p.id === requirement.packId);
    if (pack === undefined) {
      throw new Error(
        `postgres database "${provider.name}" does not list extension pack ` +
          `"${requirement.packId}" in its prisma.config.ts extensions — service ` +
          `"${edge.to}" requires it. Add the pack and run migration plan.`,
      );
    }
    // A pack listed at the wrong head is the failure this check exists for:
    // the migration step would take the database to the configured head while
    // the service is typed against a different one.
    const head = pack.contractSpace?.headRef.hash;
    if (head !== requirement.headHash) {
      throw new Error(
        `postgres database "${provider.name}" lists extension pack ` +
          `"${requirement.packId}" at head ${head ?? '(no contract space)'}, but service ` +
          `"${edge.to}" requires ${requirement.headHash}. Upgrade the pack and run ` +
          'migration plan.',
      );
    }
  }
}
