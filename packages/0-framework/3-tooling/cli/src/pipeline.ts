/**
 * The shared prefix of `deploy`/`destroy`/`dev` (deploy-cli.md § The
 * pipeline; local-dev spec § 6): entry load, Load,
 * registry coverage validation, name resolution, assemble. Deploy and dev
 * diverge after this — deploy resolves containers and runs its preflight
 * against the hosted providers, dev against the local ones — so everything
 * up to and including assemble lives here once, consumed verbatim by both
 * `run()` (main.ts) and `runDev()` (dev/run-dev.ts), so the two pipelines
 * cannot drift.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type AssembledServices,
  type AssembleEvent,
  assembleServices,
  type RunAssembler,
} from '@internal/assemble';
import type { Graph } from '@internal/core';
import { assertAppName, GraphCheckError, Load } from '@internal/core';
import type {
  AppConfiguration,
  AppSecrets,
  ExtensionDescriptor,
  PrismaAppConfig,
} from '@internal/core/config';
import { secretsKeys } from '@internal/core/deploy';
import { CliStructuredError, type StructuredError } from '@internal/foundation/errors';
import type { Result } from '@internal/foundation/result';
import { readAppConfiguration, readAppSecrets } from './app-configuration.ts';
import {
  type ComposerConfigSource,
  type ConfigFinding,
  checkComposerConfig,
  configFileMissing,
  entryMissing,
} from './composer-config.ts';
import { type LoadedApp, loadEntry, loadSectionApp } from './load-entry.ts';
import { credentialLookingValues, SecretRedaction, valuesUnderSecretsKeys } from './redaction.ts';
import { validateRegistryCoverage } from './validate-coverage.ts';

/** The app is loaded and checked, and assemble is about to start; then one assemble event per service. */
export type PipelineEvent = { readonly kind: 'loaded' } | AssembleEvent;

/** A caller's check of the app before any service is assembled. A failure stops the run with that error. */
export type BeforeAssemble = (app: {
  readonly name: string;
}) => Result<void, StructuredError> | Promise<Result<void, StructuredError>>;

/** Injectable seams so tests can drive the pipeline without a real wrapper build. */
export interface PipelineDeps {
  readonly runAssembler?: RunAssembler | undefined;
  /** Progress, for a caller that reports each step. */
  readonly onEvent?: ((event: PipelineEvent) => void) | undefined;
  readonly beforeAssemble?: BeforeAssemble | undefined;
  /** `prisma dev`: a service whose build adapter declares a dev server is recorded instead of assembled (ADR-0056). */
  readonly devServers?: boolean | undefined;
  /** Read the app secrets too: `deploy` and `dev` do; `destroy` does not, and its `secrets` is empty. */
  readonly readSecrets?: boolean | undefined;
  /** Collects the known secrets and the credential-looking values, for redaction. A new one when not given. */
  readonly redaction?: SecretRedaction | undefined;
}

export interface PipelineResult {
  /** The checked config, with `file` absolute. */
  readonly configSource: ComposerConfigSource;
  readonly app: LoadedApp;
  readonly graph: Graph;
  readonly name: string;
  readonly assembled: AssembledServices;
  /** The app configuration read for this run. In memory only. */
  readonly configuration: AppConfiguration;
  /** The app secrets read for this run. In memory only: never written to a file, an event, a result or a report. */
  readonly secrets: AppSecrets;
}

const NO_SECRETS = Object.freeze({});

export interface AppIdentity {
  readonly config: PrismaAppConfig;
  readonly name: string;
}

function configError(
  findings: readonly [ConfigFinding, ...ConfigFinding[]],
  file: string,
): CliStructuredError {
  const [first] = findings;
  return new CliStructuredError(first.code, first.summary, {
    ...(first.why === undefined ? {} : { why: first.why }),
    fix: first.fix,
    where: { path: first.where ?? file },
    meta: {
      ...(first.field === undefined ? {} : { field: first.field }),
      findings,
    },
  });
}

/**
 * Refuses a caller's config with the same findings, in the same order, as the CLI's section validator.
 * The error is the first finding and carries all of them in `meta.findings`. Returns the config with `file` resolved against `cwd`.
 */
export function checkConfigSource(source: ComposerConfigSource, cwd: string): ComposerConfigSource {
  const file = path.resolve(cwd, source.file);
  if (!fs.existsSync(file)) throw configError([configFileMissing(file)], file);
  const checked = checkComposerConfig(source.value, file);
  if (!checked.ok) throw configError(checked.findings, file);
  return { value: checked.value, file };
}

/** The entry module's absolute path, and what to check when it cannot be loaded. */
export interface ResolvedEntry {
  readonly path: string;
  readonly fix: string;
}

/**
 * Resolves the entry module. An override (`--entry`, or an operation's `entry` input) resolves
 * against `cwd`; the section's `entry` resolves against the directory of the file that declares it,
 * as the CLI engine resolves path fields in prisma.config.ts.
 */
export function resolveEntryPath(
  override: string | undefined,
  source: ComposerConfigSource,
  cwd: string,
): ResolvedEntry {
  if (override !== undefined) {
    return {
      path: path.resolve(cwd, override),
      fix:
        `Check the \`--entry\` path (the \`entry\` input when calling @prisma/composer/control) "${override}". ` +
        `It is relative to the current directory, ${cwd}.`,
    };
  }
  const configured = source.value.entry;
  if (configured === undefined) throw configError([entryMissing], source.file);
  return {
    path: path.resolve(path.dirname(source.file), configured),
    fix: `Check \`entry: "${configured}"\` in ${source.file}. It is relative to that file's directory.`,
  };
}

/** The root: the entry module, or the section's `app` from a native import of prisma.config.ts. */
async function loadApp(
  override: string | undefined,
  source: ComposerConfigSource,
  cwd: string,
): Promise<LoadedApp> {
  const given = source.value.app;
  if (override !== undefined || given === undefined) {
    const resolved = resolveEntryPath(override, source, cwd);
    return loadEntry(resolved.path, cwd, resolved.fix);
  }
  const loaded = await loadSectionApp(source.file);
  if (loaded.root.name !== given.name) {
    throw new CliStructuredError(
      'CONFIG.APP_MISMATCH',
      `The \`deploy\` section passed in names the app "${given.name}", but ${source.file} holds "${loaded.root.name}".`,
      {
        why: 'The app is read from a native import of the file, so the section passed in must be the one that file declares.',
        fix: "Pass the `deploy` property of that file's default export, with that file as `file`.",
        where: { path: source.file },
      },
    );
  }
  return loaded;
}

/**
 * The pipeline's front — entry load and name resolution —
 * WITHOUT Load, coverage, or assemble. `log` needs only who the app is (its
 * config and resolved name) to reach the already-running local instance; it
 * neither builds nor provisions, so it must not require the user's built
 * output the way the full pipeline does.
 */
export async function resolveAppIdentity(
  entry: string | undefined,
  overrideName: string | undefined,
  cwd: string,
  config: ComposerConfigSource,
): Promise<AppIdentity> {
  const checked = checkConfigSource(config, cwd);
  const { value } = checked;
  const app = await loadApp(entry, checked, cwd);
  const name = overrideName ?? app.root.name;
  if (name.length === 0) {
    throw new CliStructuredError('COMPOSE.NAME_MISSING', 'The root node has no name.', {
      fix: 'Name it at authoring, or pass --name.',
    });
  }
  assertAppName(name);
  return { config: value, name };
}

/**
 * Runs entry load, name resolution, Load, registry coverage, and assemble — steps 1–7 below. `onAssembleError`, when
 * given, lets a caller decorate an assemble failure with command-specific
 * guidance (destroy's "build first" hint) without this shared step knowing
 * about any one command.
 */
export async function runPipeline(
  entry: string | undefined,
  overrideName: string | undefined,
  environment: string,
  cwd: string,
  source: ComposerConfigSource,
  deps: PipelineDeps = {},
  onAssembleError?: (error: Error) => Error,
): Promise<PipelineResult> {
  const configSource = checkConfigSource(source, cwd);
  const config = configSource.value;

  // 1. Import the app's root.
  const app = await loadApp(entry, configSource, cwd);

  // 2. Resolve the name. It is the root's address, so Load needs it (ADR-0057).
  const name = overrideName ?? app.root.name;
  if (name.length === 0) {
    throw new CliStructuredError('COMPOSE.NAME_MISSING', 'The root node has no name.', {
      fix: 'Name it at authoring, or pass --name.',
    });
  }

  // 3. Read the app secrets, then the app configuration.
  const redaction = deps.redaction ?? new SecretRedaction(process.env);
  const adapterInput = { environment, configFile: configSource.file };
  const secrets: AppSecrets =
    deps.readSecrets === true ? await readAppSecrets(config, adapterInput) : NO_SECRETS;
  const configuration = await readAppConfiguration(config, adapterInput);
  redaction.addCredentialLookingValues(credentialLookingValues(configuration));

  // 4. Load — core's LoadError (unwired connection input, etc.) surfaces as-is.
  const graph = Load(app.root, {
    id: name,
    environment: { name: environment },
    configuration,
  });
  redaction.addKnownSecrets(valuesUnderSecretsKeys(configuration, secrets, secretsKeys(graph)));

  checkGraph(graph, config.extensions);

  // 5. Registry coverage: every node/build in the graph has a matching descriptor in the config.
  validateRegistryCoverage(graph, config);

  // 6. The caller's own check.
  const allowed = await deps.beforeAssemble?.({ name });
  if (allowed?.ok === false) {
    const { code, message, ...details } = allowed.failure;
    throw new CliStructuredError(code, message, details);
  }

  // 7. Assemble each service through the config's registries.
  deps.onEvent?.({ kind: 'loaded' });
  let assembled: AssembledServices;
  try {
    assembled = await assembleServices(graph, config, cwd, deps.runAssembler, deps.onEvent, {
      configDirectory: path.dirname(configSource.file),
      devServers: deps.devServers === true,
    });
  } catch (error) {
    if (onAssembleError !== undefined && error instanceof Error) {
      throw onAssembleError(error);
    }
    throw error;
  }

  return { configSource, app, graph, name, assembled, configuration, secrets };
}

function checkGraph(graph: Graph, extensions: readonly ExtensionDescriptor[]): void {
  for (const extension of extensions) {
    try {
      extension.checkGraph?.(graph);
    } catch (error) {
      if (error instanceof GraphCheckError) {
        throw new GraphCheckError(error.message, { extension: extension.id });
      }
      throw error;
    }
  }
}
