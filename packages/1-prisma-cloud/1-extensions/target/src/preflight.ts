import type { Graph, ServiceNode } from '@internal/core';
import { inputManifest } from '@internal/core';
import type {
  PlatformVariableReader,
  PreflightInput,
  UnsetPlatformVariable,
} from '@internal/core/config';
import {
  composerClientOf,
  fromEnv,
  type ManagementApiClient,
  ManagementClient,
  managementClientLayer,
} from '@internal/lowering';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { prismaCloudContainerOf } from './container.ts';
import type { DeployPreflightPayload } from './control/preflight-payload.ts';
import {
  addReader,
  missingVariableNames,
  missingVariablesText,
  optionalVariablesText,
} from './missing-variables-text.ts';
import { resolveOrmConfig } from './orm-config.ts';
import { isPostgresResourceNode, requiredPackHeadOf } from './orm-postgres.ts';
import { inputVariableNames, unreadVariables } from './preflight-names.ts';
import { checkPublicUrls } from './public-url.ts';
import { checkRequirements, type MissingVariables } from './required-variables.ts';
import { templateVariableMarkerKey } from './template-variables.ts';
import { isDatabaseName, isSetAtBoot } from './variable-name.ts';

interface BranchResponse<T> {
  readonly data?: T;
  readonly error?: unknown;
  readonly response: Response;
}

/** The body `send` answers with, or a failure that stops the deploy and names the call and the branch. */
async function readFromBranch<T>(
  branchId: string,
  path: string,
  send: () => Promise<BranchResponse<T>>,
): Promise<T> {
  const { data, error, response } = await send().catch((cause: unknown) => {
    throw branchReadError(
      branchId,
      path,
      `failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  });
  if (data !== undefined) return data;
  const body = error === undefined || error === '' ? 'no body' : JSON.stringify(error);
  throw branchReadError(branchId, path, `answered HTTP ${response.status} with ${body}`);
}

async function readBranchVariables(client: ManagementApiClient, branchId: string) {
  const path = `/v1/branches/${branchId}/variables`;
  const { data, pagination } = await readFromBranch(branchId, path, () =>
    client.GET('/v1/branches/{branchId}/variables', { params: { path: { branchId } } }),
  );
  if (pagination.hasMore) {
    throw branchReadError(
      branchId,
      path,
      'answered with only the first page of a list, and this version of Composer reads one page. Upgrade Composer, then deploy again',
    );
  }
  return data;
}

async function readVariableGroup(client: ManagementApiClient, branchId: string) {
  const { data } = await readFromBranch(branchId, `/v1/branches/${branchId}`, () =>
    client.GET('/v1/branches/{branchId}', { params: { path: { branchId } } }),
  );
  return data.variableGroup;
}

type VariableGroup = Awaited<ReturnType<typeof readVariableGroup>>;

/** The preflight input typed against this extension's own client — the concrete form of the framework's erased `PreflightInput<unknown>`. */
export type PrismaCloudPreflightInput = PreflightInput<ManagementApiClient>;

// ——— Preflight errors (centralized; ADR-0029). Values are never logged. ———

const tokenRequiredError = (): Error =>
  new Error('environment variable PRISMA_SERVICE_TOKEN is required for deploy preflight.');

const branchMissingError = (environment: string): Error =>
  new Error(
    `deploy preflight: the container for the environment "${environment}" holds no branch id. This is a bug in Composer.`,
  );

const branchReadError = (branchId: string, path: string, problem: string, cause?: unknown): Error =>
  new Error(
    `Deploy failed. Composer could not check which variables the branch "${branchId}" receives: GET ${path} ${problem}.`,
    { cause },
  );

/** `value` as one POSIX shell word: single-quoted, each embedded `'` written as `'\''`. */
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const setCommand = (name: string, projectId: string, group: VariableGroup): string =>
  `prisma project variable add ${shellQuote(`${name}=<value>`)} --project ${shellQuote(projectId)} --group ${shellQuote(group.name)}`;

/** Given instead of a command: the value at hand is often a development database's URL, and a command invites pasting it. */
const DATABASE_URL_ADVICE =
  'If your app declares its database, the service gets the URL from that, and you can ignore this. Otherwise set it to the URL of the database this environment should use, not a development one.';

function howToSet(names: readonly string[], projectId: string, group: VariableGroup): string {
  return [
    `Set ${names.length === 1 ? 'it' : 'them'} on the platform, then deploy again:`,
    ...names.map((name) => `  - ${setCommand(name, projectId, group)}`),
  ].join('\n');
}

function requiredError(
  required: readonly MissingVariables[],
  unset: ReadonlySet<string>,
  readers: ReadonlyMap<string, readonly PlatformVariableReader[]>,
  projectId: string,
  group: VariableGroup,
): Error {
  const requiredNames = missingVariableNames(required);
  const optionalNames = [...unset].filter((name) => !requiredNames.includes(name)).sort();
  return new Error(
    [
      `Deploy failed. ${missingVariablesText(required, readers)}`,
      howToSet(requiredNames, projectId, group),
      ...(optionalNames.length === 0 ? [] : [optionalVariablesText(optionalNames, readers)]),
    ].join('\n\n'),
  );
}

const managedBySystemError = (names: readonly string[]): Error =>
  new Error(
    `Deploy failed. ${names.map((name) => `"${name}"`).join(', ')} ${names.length === 1 ? 'is a platform variable' : 'are platform variables'} that Prisma Cloud manages itself, so the app cannot read ${names.length === 1 ? 'it' : 'them'} as its own. Rename ${names.length === 1 ? 'it' : 'them'} in the app.`,
  );

const invalidInputError = (serviceAddress: string, message: string): Error =>
  new Error(`invalid input for service "${serviceAddress}": ${message}`);

/** Deletes only what an older Composer stored. On a preview that is on the branch; `--role preview` holds the user's value for every preview. */
function deleteCommand(
  name: string,
  projectId: string,
  branchId: string | undefined,
  environment: string,
): string {
  const remove = `prisma project env delete ${shellQuote(name)} --project ${shellQuote(projectId)}`;
  return `${remove} ${branchId === undefined ? '--role production' : `--branch ${shellQuote(environment)}`}`;
}

function composerWroteVariableError(
  names: readonly string[],
  projectId: string,
  branchId: string | undefined,
  environment: string,
): Error {
  const commands = names.flatMap((name) => [
    deleteCommand(name, projectId, branchId, environment),
    deleteCommand(templateVariableMarkerKey(name), projectId, branchId, environment),
  ]);
  return new Error(
    'Deploy failed before any resource was created, changed or deleted. ' +
      `This app reads ${names.join(', ')} as a platform variable, but Composer wrote ${names.length === 1 ? 'that variable' : 'those variables'} ` +
      'for a template Service that this app no longer has, so this deploy would delete ' +
      `${names.length === 1 ? 'it' : 'them'} and the service would start without ${names.length === 1 ? 'it' : 'them'}.\n\n` +
      'Deploy once without reading the variable, so that Composer removes its own rows, then set your own value if the environment has none. ' +
      'Or delete both rows now, set your own value if the environment has none, and deploy again:\n' +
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

interface LeftOut {
  readonly name: string;
  readonly reader: { readonly service: string };
}

/** By service address, when each left-out variable that the operator set for the branch last changed. Undefined when there is none. */
function leftOutSetByOperator(
  leftOut: readonly LeftOut[],
  received: ReadonlyMap<
    string,
    { readonly updatedAt: string; readonly isManagedBySystem: boolean }
  >,
): DeployPreflightPayload['leftOut'] {
  const versions: Record<string, Record<string, string>> = {};
  for (const { name, reader } of leftOut) {
    const variable = received.get(name);
    if (variable === undefined || variable.isManagedBySystem) continue;
    versions[reader.service] = { ...versions[reader.service], [name]: variable.updatedAt };
  }
  return Object.keys(versions).length === 0 ? undefined : versions;
}

export async function runPreflight(
  input: PrismaCloudPreflightInput,
  deps?: { readonly client?: ManagementApiClient },
): Promise<DeployPreflightPayload> {
  checkPublicUrls(input.graph);
  const { projectId, branchId, defaultBranchId } = prismaCloudContainerOf(input.container);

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
  const leftOut = Object.entries(input.leftOutVariables ?? {}).flatMap(([service, variables]) =>
    variables
      .filter(({ name }) => !isSetAtBoot(name))
      .map(({ name, file }) => ({
        name,
        reader: { kind: 'left-out-file', service, file } as const,
      })),
  );
  const checked = new Set([...names, ...leftOut.map((variable) => variable.name)]).size;
  if (checked === 0) {
    input.report?.({ checked, unset: [] });
    return { updatedAt: new Map() };
  }

  const client = composerClientOf(input.credentials) ?? deps?.client ?? (await managementClient());
  const deployBranchId = branchId ?? defaultBranchId;
  if (deployBranchId === undefined) throw branchMissingError(input.environment);
  const received = new Map(
    (await readBranchVariables(client, deployBranchId)).map((variable) => [variable.key, variable]),
  );
  const updatedAt = new Map<string, string>();
  const unset = new Set<string>();
  const managedBySystem: string[] = [];
  for (const name of names) {
    const variable = received.get(name);
    if (variable === undefined) {
      unset.add(name);
      continue;
    }
    updatedAt.set(name, variable.updatedAt);
    if (variable.isManagedBySystem) managedBySystem.push(name);
  }
  if (managedBySystem.length > 0) throw managedBySystemError(managedBySystem);
  const leftByTemplate = [...updatedAt.keys()].filter((name) =>
    received.has(templateVariableMarkerKey(name)),
  );
  if (leftByTemplate.length > 0) {
    throw composerWroteVariableError(leftByTemplate, projectId, branchId, input.environment);
  }
  const leftOutVersions = leftOutSetByOperator(leftOut, received);
  const payload = {
    updatedAt,
    ...(leftOutVersions === undefined ? {} : { leftOut: leftOutVersions }),
  };
  const missingLeftOut = leftOut.filter((variable) => !received.has(variable.name));
  if (unset.size === 0 && missingLeftOut.length === 0) {
    input.report?.({ checked, unset: [] });
    return payload;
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
  for (const { name, reader } of missingLeftOut) addReader(readers, name, reader);
  const missing = new Set([...unset, ...missingLeftOut.map((variable) => variable.name)]);

  const group = await readVariableGroup(client, deployBranchId);
  if (required.length > 0) {
    throw requiredError(required, missing, readers, projectId, group);
  }
  const findings: UnsetPlatformVariable[] = [...missing].sort().map((name) => ({
    name,
    readers: readers.get(name) ?? [],
    ...(isDatabaseName(name)
      ? { commands: [], advice: DATABASE_URL_ADVICE }
      : { commands: [setCommand(name, projectId, group)] }),
  }));
  input.report?.({ checked, unset: findings });
  return payload;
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
