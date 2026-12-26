/**
 * Local compute-cluster providers: `Prisma.App` and
 * `Prisma.Deployment` become clients of the machine-scoped Compute emulator;
 * `Prisma.EnvironmentVariable` becomes a row in the app's env store;
 * `Prisma.Project` is an identity stand-in. Attributes match the hosted provider's
 * shapes; fields the emulator cannot answer are left absent, and both
 * `appEndpointDomain`s carry the emulator's local URL. Nothing here reads
 * `process.cwd()`; the environment is read only for the variables a service's
 * rows point at.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { LocalTargetProvidersInput } from '@internal/core/config';
import { toProviderError } from '@internal/core/deploy';
import { computeClient } from '@internal/dev-emulators';
import {
  collectPlatformMarkers,
  composerKey,
  INPUT_KEY_NAME,
  ownKeyPrefix,
} from '@internal/input-document';
import { readComputeInputDocument } from '@internal/lowering/compute';
import { App, Deployment, EnvironmentVariable, Project } from '@internal/prisma-provider';
import { deepEqual, isResolved } from 'alchemy/Diff';
import * as Output from 'alchemy/Output';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import type * as Layer from 'effect/Layer';
import * as Predicate from 'effect/Predicate';
import * as Redacted from 'effect/Redacted';
import { artifactDirOf, envStore } from './app-files.ts';
import { appScopeOf } from './app-name.ts';
import { extractComputeArtifact } from './artifact-extract.ts';
import {
  type AppScope,
  deleteNodeInstance,
  ensureServiceInstance,
  liveServiceInstance,
  withServiceAddresses,
} from './emulator-instances.ts';
import { DEV_TIMESTAMP, projectIdOfInput } from './local-attributes.ts';

/** Reads an app id from the provider's `app` input: a plain string or a resolved `Prisma.App` attributes record. */
function appIdOfInput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Predicate.isObject(value) && typeof value['appId'] === 'string') return value['appId'];
  throw new Error(`local Deployment received an app reference it cannot read: ${String(value)}`);
}

/**
 * The artifact's own sha256, streamed from its bytes — the digest that names
 * the unpacked artifact directory and identifies the deployment. Memoized on
 * (path, size, mtime): every converge re-runs providers and artifacts run to
 * hundreds of megabytes.
 */
const artifactHashes = new Map<string, string>();

async function artifactSha256(artifactPath: string): Promise<string> {
  const stat = await fs.promises.stat(artifactPath);
  const identity = `${artifactPath}:${String(stat.size)}:${String(stat.mtimeMs)}`;
  const memoized = artifactHashes.get(identity);
  if (memoized !== undefined) return memoized;
  const hash = crypto.createHash('sha256');
  const handle = await fs.promises.open(artifactPath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    while (bytesRead > 0) {
      hash.update(buffer.subarray(0, bytesRead));
      ({ bytesRead } = await handle.read(buffer, 0, buffer.length, null));
    }
  } finally {
    await handle.close();
  }
  const digest = hash.digest('hex');
  artifactHashes.set(identity, digest);
  return digest;
}

const COMPOSER_NAMESPACE_PREFIX = 'COMPOSER_';

/**
 * Scopes `env.json` to what THIS service, which runs a dev server, may see: rows it owns
 * (`COMPOSER_<its address>_*`) plus every unprefixed (platform-owned,
 * app-wide) row. Materializing the app-wide set locally causes spurious
 * restarts — an early service's snapshot "completes" on the second converge
 * and diffs as changed — and the dropped sibling rows have no sanctioned
 * reader.
 */
export function scopedEnvRows(
  allRows: Readonly<Record<string, string>>,
  address: string,
): Record<string, string> {
  const ownPrefix = ownKeyPrefix(address);
  const scoped: Record<string, string> = {};
  for (const [key, value] of Object.entries(allRows)) {
    if (key.startsWith(ownPrefix) || !key.startsWith(COMPOSER_NAMESPACE_PREFIX)) {
      scoped[key] = value;
    }
  }
  return scoped;
}

export function platformVariables(
  rows: Readonly<Record<string, string>>,
  address: string,
): { readonly plain: ReadonlySet<string>; readonly secrets: ReadonlySet<string> } {
  return variablesNamedBy(inputDocumentIn(rows, address));
}

function inputDocumentIn(rows: Readonly<Record<string, string>>, address: string): unknown {
  const document = rows[composerKey(address, INPUT_KEY_NAME)];
  return document === undefined ? undefined : JSON.parse(document);
}

function variablesNamedBy(document: unknown): {
  readonly plain: ReadonlySet<string>;
  readonly secrets: ReadonlySet<string>;
} {
  const plain = new Set<string>();
  const secrets = new Set<string>();
  for (const marker of collectPlatformMarkers(document)) {
    (marker.secret ? secrets : plain).add(marker.name);
  }
  return { plain, secrets };
}

function manifestMissingAddressError(): Error {
  return new Error(
    'artifact manifest carries no address — repackage with a current @prisma/composer.',
  );
}

interface ComputeManifest {
  readonly manifestVersion: string;
  readonly entrypoint: string;
  readonly address?: string;
  readonly listens?: boolean;
}

function isComputeManifest(value: unknown): value is ComputeManifest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'manifestVersion' in value &&
    typeof value.manifestVersion === 'string' &&
    'entrypoint' in value &&
    typeof value.entrypoint === 'string' &&
    (!('address' in value) || typeof value.address === 'string') &&
    (!('listens' in value) || typeof value.listens === 'boolean')
  );
}

/**
 * Reads the address the artifact was packaged for, and whether the service
 * listens on its port, out of its own `compute.manifest.json` — intrinsic
 * artifact metadata (the SAME manifest `bootstrap.js` was baked from), never
 * dev config threaded through the platform's `Deployment` primitive
 * (local-dev spec § 4, REVERTED — operator review of #162).
 */
export function readComputeManifest(artifactDir: string): {
  readonly address: string;
  readonly listens: boolean;
} {
  const manifestPath = path.join(artifactDir, 'compute.manifest.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw manifestMissingAddressError();
  }
  if (!isComputeManifest(parsed) || parsed.address === undefined) {
    throw manifestMissingAddressError();
  }
  return { address: parsed.address, listens: parsed.listens !== false };
}

export interface PlatformVariableValues {
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly secrets: Readonly<Record<string, string>>;
}

/** A service process's environment: its `variables`, its port, the platform variables its input `document` names, and `PATH` and `HOME`. */
export function processEnv(
  address: string,
  port: number,
  variables: Readonly<Record<string, string>>,
  document: unknown,
  { configuration, secrets }: PlatformVariableValues,
): Record<string, string> {
  const env: Record<string, string> = { ...variables };
  env[composerKey(address, 'PORT')] = JSON.stringify(port);
  const named = variablesNamedBy(document);
  const setIfText = (name: string, value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) env[name] = value;
  };
  for (const name of named.secrets) setIfText(name, secrets[name]);
  for (const name of named.plain) {
    if (!named.secrets.has(name)) setIfText(name, configuration[name]);
  }
  if (process.env['PATH'] !== undefined) env['PATH'] = process.env['PATH'];
  if (process.env['HOME'] !== undefined) env['HOME'] = process.env['HOME'];
  return env;
}

/** The environment of a service that runs a dev server, which has no deployment: its variables and input document come from `env.json` (ADR-0056). */
export async function devServerEnv(
  scope: AppScope,
  address: string,
  port: number,
  platform: PlatformVariableValues,
): Promise<Record<string, string>> {
  const variables = scopedEnvRows(await envStore(scope).read(), address);
  return processEnv(address, port, variables, inputDocumentIn(variables, address), platform);
}

function localUrl(port: number): string {
  return `http://localhost:${String(port)}`;
}

/**
 * `Prisma.App` → the Compute emulator: finds or creates the instance that
 * runs the service, which holds the service's port. The app id here IS the
 * service's own address. An App whose instance was re-created on another
 * port is updated, so its dependents get the new URL. Deleting an App (its
 * service was removed) deletes its instance.
 */
export function LocalAppProvider(
  input: LocalTargetProvidersInput,
): Layer.Layer<Provider.Provider<App>> {
  const service: Provider.ProviderService<App> = {
    list: () => Effect.succeed([]),
    reconcile: ({ id, news }) =>
      Effect.tryPromise({
        try: async () => {
          // The resource ID is the node's address, the record's key (ADR-0057).
          const name = id;
          const { instance } = await ensureServiceInstance(appScopeOf(input), name);
          const url = localUrl(instance.port);
          return {
            appId: name,
            name,
            projectId: projectIdOfInput(news.project),
            regionId: news.regionId ?? 'us-east-1',
            branchId: news.branchId ?? null,
            latestDeploymentId: null,
            appEndpointDomain: url,
            createdAt: DEV_TIMESTAMP,
            logicalId: null,
          } satisfies App['Attributes'];
        },
        catch: toProviderError,
      }),
    diff: ({ output }) =>
      Effect.tryPromise({
        try: async () => {
          if (output === undefined) return undefined;
          const live = await liveServiceInstance(appScopeOf(input), output.name);
          if (live?.url === output.appEndpointDomain) return undefined;
          return { action: 'update' as const };
        },
        catch: toProviderError,
      }),
    delete: ({ output }) =>
      Effect.tryPromise({
        try: () => deleteNodeInstance(appScopeOf(input), output.name),
        catch: toProviderError,
      }),
    read: ({ output }) => Effect.succeed(output),
  };
  return Provider.effect(App, Effect.succeed(service));
}

/** `Prisma.EnvironmentVariable` → a key/value row in the app's `env.json`. The provider's value is `Redacted`; env.json holds the plain string the child process is given. */
export function LocalEnvironmentVariableProvider(
  input: LocalTargetProvidersInput,
): Layer.Layer<Provider.Provider<EnvironmentVariable>> {
  const service: Provider.ProviderService<EnvironmentVariable> = {
    list: () => Effect.succeed([]),
    reconcile: ({ news }) =>
      Effect.tryPromise({
        try: async () => {
          await envStore(appScopeOf(input)).update((current) => ({
            ...current,
            [news.key]: Redacted.value(news.value),
          }));
          return {
            environmentVariableId: news.key,
            projectId: projectIdOfInput(news.project),
            branchId: news.branchId ?? null,
            class: news.class,
            key: news.key,
            value: news.value,
            valueKid: '',
            isManagedBySystem: false,
            createdAt: DEV_TIMESTAMP,
            updatedAt: DEV_TIMESTAMP,
          } satisfies EnvironmentVariable['Attributes'];
        },
        catch: toProviderError,
      }),
    // The app's file can lack a value that Alchemy's state holds, or hold
    // another one: it was deleted, edited, or never written by this release.
    // A right value returns undefined, not `noop`, so that Alchemy still
    // compares the properties and applies a changed value.
    diff: ({ output }) =>
      Effect.tryPromise({
        try: async () => {
          if (output === undefined) return undefined;
          const stored = (await envStore(appScopeOf(input)).read())[output.key];
          return stored === Redacted.value(output.value)
            ? undefined
            : { action: 'update' as const };
        },
        catch: toProviderError,
      }),
    delete: ({ output }) =>
      Effect.tryPromise({
        try: async () => {
          await envStore(appScopeOf(input)).update((current) => {
            const next = { ...current };
            delete next[output.key];
            return next;
          });
        },
        catch: toProviderError,
      }),
  };
  return Provider.effect(EnvironmentVariable, Effect.succeed(service));
}

const plainTexts = (
  variables: Readonly<Record<string, string | Redacted.Redacted<string>>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(variables).map(([name, value]) => [
      name,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );

/**
 * `Prisma.Deployment` → unpacks the artifact once per hash, finds the
 * service's emulator instance and its port, builds the child's env from the
 * deployment's `variables` and the input document the artifact carries, and
 * puts the deployment — the emulator (re)starts the child only when the hash or env actually changed.
 * `portMapping` is ignored on purpose: the emulator owns port allocation, and
 * the child learns its port from `COMPOSER_<ADDRESS>_PORT` in that env.
 */
export function LocalDeploymentProvider(
  input: LocalTargetProvidersInput,
): Layer.Layer<Provider.Provider<Deployment>> {
  const service: Provider.ProviderService<Deployment> = {
    list: () => Effect.succeed([]),
    reconcile: ({ news }) =>
      Effect.tryPromise({
        try: async (): Promise<Deployment['Attributes']> => {
          const appId = appIdOfInput(news.app);
          if (news.artifactPath === undefined) {
            throw new Error('local Deployment requires an artifactPath — nothing to run.');
          }
          const artifactHash = await artifactSha256(news.artifactPath);

          const artifactDir = artifactDirOf(appScopeOf(input), artifactHash);
          if (!fs.existsSync(artifactDir)) {
            extractComputeArtifact(news.artifactPath, artifactDir);
          }
          const { address, listens } = readComputeManifest(artifactDir);

          const { instance } = await ensureServiceInstance(appScopeOf(input), appId);
          const env = processEnv(
            address,
            instance.port,
            plainTexts(news.variables ?? {}),
            readComputeInputDocument(artifactDir),
            { configuration: input.plainVariableText, secrets: input.namedSecrets },
          );
          try {
            await computeClient().putDeployment(instance.id, {
              artifactDir,
              artifactHash,
              env,
              listens,
            });
          } catch (error) {
            throw withServiceAddresses(error, [{ address, instance }]);
          }

          const url = localUrl(instance.port);
          return {
            deploymentId: artifactHash,
            appId,
            // The emulator has no Foundry: the artifact digest is the only
            // identity a local deployment has, and it is what the hosted provider's
            // recovery-by-version lookup would be given.
            foundryVersionId: artifactHash,
            status: 'running',
            previewDomain: null,
            artifactHash,
            appEndpointDomain: url,
            createdAt: DEV_TIMESTAMP,
          } satisfies Deployment['Attributes'];
        },
        catch: toProviderError,
      }),
    // An instance that no longer runs this deployment — re-created after the
    // emulator lost it, or never deployed — needs the deployment again, even
    // when nothing in the app changed, and so does an artifact no longer
    // unpacked in the app's folder. Otherwise the deployment changes
    // only when what it runs changes. `app` is left out, as the hosted
    // provider leaves it out: it carries the deployment's ordering edges,
    // which are unresolved while planning, and a local App's id never moves.
    diff: ({ olds, news, output }) =>
      Effect.tryPromise({
        try: async () => {
          if (output === undefined) return undefined;
          const live = await liveServiceInstance(appScopeOf(input), output.appId);
          const { artifactHash } = output;
          if (live?.artifactHash !== artifactHash) return { action: 'update' as const };
          const unpacked =
            artifactHash === undefined ||
            fs.existsSync(artifactDirOf(appScopeOf(input), artifactHash));
          if (!unpacked) return { action: 'update' as const };
          if (Output.isOutput(news) || Effect.isEffect(news)) return { action: 'update' as const };
          const next = {
            artifactPath: news.artifactPath,
            artifactContentType: news.artifactContentType,
            triggers: news.triggers,
            variables: news.variables,
            portMapping: news.portMapping,
          };
          const previous = {
            artifactPath: olds.artifactPath,
            artifactContentType: olds.artifactContentType,
            triggers: olds.triggers,
            variables: olds.variables,
            portMapping: olds.portMapping,
          };
          return isResolved(next) && deepEqual(next, previous)
            ? { action: 'noop' as const }
            : { action: 'update' as const };
        },
        catch: toProviderError,
      }),
    // Content-addressed, cheap to leave unpacked; `--fresh` removes the
    // app's folder, and deleting the App deletes the emulator's instance.
    delete: () => Effect.void,
  };
  return Provider.effect(Deployment, Effect.succeed(service));
}

/**
 * `Prisma.Project` — identity only; present so the provider collection stays
 * total. No lowering yields a `Project` resource today (mirrors the hosted
 * wiring, where the container resolves the project pre-alchemy).
 */
export function LocalProjectProvider(
  _input: LocalTargetProvidersInput,
): Layer.Layer<Provider.Provider<Project>> {
  const service: Provider.ProviderService<Project> = {
    list: () => Effect.succeed([]),
    reconcile: ({ id, news }) =>
      Effect.succeed({
        projectId: 'local',
        projectName: news.name ?? id,
        workspaceId: 'local',
        createdAt: DEV_TIMESTAMP,
        defaultRegion: null,
        databaseId: undefined,
        defaultConnectionId: undefined,
        directConnectionString: undefined,
        pooledConnectionString: undefined,
        accelerateConnectionString: undefined,
        host: undefined,
        user: undefined,
        password: undefined,
      } satisfies Project['Attributes']),
    delete: () => Effect.void,
  };
  return Provider.effect(Project, Effect.succeed(service));
}
