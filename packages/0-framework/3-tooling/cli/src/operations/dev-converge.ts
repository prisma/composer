/**
 * One `prisma dev` converge as plain data, and the steps that run it: Load,
 * `lower()` against the local target, then Alchemy's plan and apply. The
 * default runs it in a new worker thread (`dev-converge-in-worker.ts`), so each
 * converge imports the app's definition files as they are on disk.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  type AppConfigurationRead,
  type AppRootNode,
  type Graph,
  Load,
  type ModuleNode,
} from '@internal/core';
import type { ContainerInstance, PrismaAppConfig } from '@internal/core/config';
import { comparableProps, nodeAddresses } from '@internal/core/deploy';
import { resolveLocalTargets } from '@internal/core/local-target';
import {
  type CliErrorEnvelope,
  CliStructuredError,
  InternalError,
} from '@internal/foundation/errors';
import type { AppConvergeEntry } from '../app-converge.ts';
import {
  type ConvergeEvent,
  type ConvergeOutcome,
  failureReasonOf,
} from '../converge-in-process.ts';
import {
  type ValueReadsChange,
  type ValueReadsSnapshot,
  valueReadsChange,
  valueReadsSnapshot,
} from '../dev/value-reads-change.ts';

/** Everything a dev converge needs from the session, as data a worker thread can receive. */
export interface DevConvergeJob {
  /** The `prisma.config.ts` that declares the `deploy` section. Absolute. */
  readonly configFile: string;
  /** The entry module. Absolute. `undefined` when the root is the `app` field of the `deploy` section. */
  readonly entry: string | undefined;
  /** Where the app's own `@prisma/composer` resolves from. */
  readonly appDir: string;
  readonly cwd: string;
  readonly name: string;
  readonly environment: string;
  readonly appConfigurationRead: AppConfigurationRead;
  /** Each service's assembled bundle: only the fields lowering reads. */
  readonly bundles: Readonly<Record<string, { readonly dir: string; readonly entry: string }>>;
  readonly unassembled: readonly string[];
  /** Each extension's local container, as its `serialize()` text, by extension id. */
  readonly containers: Readonly<Record<string, string>>;
  readonly preflightPayloads: Readonly<Record<string, string>>;
  readonly devDir: string;
  readonly plainVariableText: Readonly<Record<string, string>>;
  readonly namedSecrets: Readonly<Record<string, string>>;
  /** The node addresses of the graph the session started with. */
  readonly nodeAddresses: readonly string[];
  /** The value reads of the graph the session started with. */
  readonly valueReads: ValueReadsSnapshot;
  /** Each service's build declaration in the graph the bundles were assembled from, by address. */
  readonly builds: Readonly<Record<string, unknown>>;
  /** The section's fingerprint at the session's first converge; `undefined` for that converge. */
  readonly sectionFingerprint: string | undefined;
}

/** Where a dev converge reports what happens while it runs. */
export interface DevConvergeReport {
  readonly onEvent: (event: ConvergeEvent) => void;
  /** Text written to the terminal while it runs: Alchemy's own, and anything the app's code prints. */
  readonly output: (text: string) => void;
}

/**
 * What one dev converge came to; each variant lists the app files the converge's import loaded.
 * `outcome`: the converge ran, or the runner refused or ended it, to this outcome.
 * `error`: a structured error stopped it before it began, as its envelope.
 * `value-reads-changed`: the app now reads other platform variables than the session prepared
 * for, so nothing was converged.
 * `config-changed`: the `deploy` section, the set of nodes or a service's build changed since the first converge, so nothing was converged.
 */
export type ConfigChange = 'section' | 'nodes' | 'build';

/** The file's content hash; undefined when it cannot be read, which counts as a change. */
export function contentHash(file: string): string | undefined {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

/** How a dev converge ends. It may delete local data, so it never stops to protect any. */
export type DevConvergeOutcome = Exclude<
  ConvergeOutcome,
  { readonly kind: 'declined' | 'data-at-risk' }
>;

export type DevConvergeResult =
  | {
      readonly kind: 'outcome';
      readonly outcome: DevConvergeOutcome;
      readonly appFiles: readonly string[];
      /** The fingerprint of the section this converge imported. */
      readonly sectionFingerprint?: string;
      /** With an entry: each file the import of `prisma.config.ts` loaded, with its content hash at that import. */
      readonly configFiles?: Readonly<Record<string, string | undefined>>;
    }
  | {
      readonly kind: 'config-changed';
      readonly reason: ConfigChange;
      readonly appFiles: readonly string[];
    }
  | {
      readonly kind: 'error';
      readonly error: CliErrorEnvelope;
      /** Set when the runtime keeps the failed lookup of a directory import that would now succeed, so only a new process loads it. */
      readonly lookupKept?: true;
      readonly appFiles: readonly string[];
    }
  | {
      readonly kind: 'value-reads-changed';
      readonly change: ValueReadsChange;
      readonly appFiles: readonly string[];
    };

/** Runs one dev converge and reports its events. Never rejects: every failure is a result. */
export type RunDevConverge = (
  job: DevConvergeJob,
  report: DevConvergeReport,
  signal?: AbortSignal,
) => Promise<DevConvergeResult>;

/** What a dev converge imported: the config, the app root, the app's converge entry, and the app files the import loaded. */
export interface LoadedDevApp {
  readonly config: PrismaAppConfig;
  readonly root: ModuleNode | AppRootNode;
  readonly entry: AppConvergeEntry;
  readonly appFiles: readonly string[];
  readonly configFiles?: Readonly<Record<string, string | undefined>>;
}

function cloneable(envelope: CliErrorEnvelope): CliErrorEnvelope {
  try {
    return structuredClone(envelope);
  } catch {
    const { meta: _meta, ...rest } = envelope;
    return rest;
  }
}

/** `error` as a result: a structured error as its envelope, any other as a failed outcome. */
export function thrownResult(error: unknown, appFiles: readonly string[] = []): DevConvergeResult {
  return CliStructuredError.is(error)
    ? { kind: 'error', error: cloneable(error.toEnvelope()), appFiles }
    : { kind: 'outcome', outcome: { kind: 'failed', reasons: [failureReasonOf(error)] }, appFiles };
}

/** Options captured inside a factory call are not compared. */
export function sectionFingerprint(config: PrismaAppConfig): string {
  return JSON.stringify({
    extensions: config.extensions.map((extension) => extension.id),
    state: config.state.extension,
    entry: config.entry,
    config: config.config?.map(String),
    secrets: config.secrets?.map(String),
  });
}

/** Each service's build declaration, by address, as data a worker thread can receive. */
export function buildsSnapshot(graph: Graph): Record<string, unknown> {
  return Object.fromEntries(
    graph.nodes.flatMap(({ id, node }) =>
      node.kind === 'service' ? [[id, comparableProps(node.build)]] : [],
    ),
  );
}

function containersOf(
  job: DevConvergeJob,
  resolved: Awaited<ReturnType<typeof resolveLocalTargets>>,
): ReadonlyMap<string, ContainerInstance> {
  const containers = new Map<string, ContainerInstance>();
  for (const [id, text] of Object.entries(job.containers)) {
    const descriptor = resolved.get(id);
    if (descriptor !== undefined) containers.set(id, descriptor.container.deserialize(text));
  }
  return containers;
}

/**
 * Lowers `app` against the local target and plans and applies it, as `job` describes. First it
 * Loads the app as `lower()` will, and refuses to converge when its value reads differ from the
 * ones the session started with.
 */
export async function convergeDevJob(
  job: DevConvergeJob,
  app: LoadedDevApp,
  report: DevConvergeReport,
  signal: AbortSignal | undefined,
): Promise<DevConvergeResult> {
  try {
    const fingerprint = sectionFingerprint(app.config);
    if (job.sectionFingerprint !== undefined && job.sectionFingerprint !== fingerprint) {
      return { kind: 'config-changed', reason: 'section', appFiles: app.appFiles };
    }
    const graph = Load(app.root, {
      id: job.name,
      environment: { name: job.environment },
      appConfigurationRead: job.appConfigurationRead,
    });
    const change = valueReadsChange(job.valueReads, valueReadsSnapshot(graph));
    if (change !== undefined) {
      return { kind: 'value-reads-changed', change, appFiles: app.appFiles };
    }
    if (!isDeepStrictEqual([...nodeAddresses(graph)].sort(), [...job.nodeAddresses].sort())) {
      return { kind: 'config-changed', reason: 'nodes', appFiles: app.appFiles };
    }
    if (!isDeepStrictEqual(job.builds, buildsSnapshot(graph))) {
      return { kind: 'config-changed', reason: 'build', appFiles: app.appFiles };
    }
    const resolved = await resolveLocalTargets(app.config);
    const containers = containersOf(job, resolved);
    const stack = app.entry.lower(app.root, app.config, {
      name: job.name,
      environment: job.environment,
      appConfigurationRead: job.appConfigurationRead,
      preparedNodeAddresses: job.nodeAddresses,
      bundles: { ...job.bundles },
      unassembled: job.unassembled,
      containers,
      preflightPayloads: new Map(Object.entries(job.preflightPayloads)),
      configDirectory: job.appDir,
      providers: app.entry.localTargetProviders(
        resolved,
        containers,
        job.devDir,
        job.plainVariableText,
        job.namedSecrets,
      ),
      state: app.entry.devState(),
    });
    const outcome = await app.entry.converge({
      operation: 'deploy',
      stack,
      stage: job.environment,
      cwd: job.cwd,
      env: {},
      dataLoss: 'permitted',
      signal,
      onEvent: report.onEvent,
      output: report.output,
    });
    if (outcome.kind === 'declined' || outcome.kind === 'data-at-risk') {
      throw new InternalError('a converge that may delete data stopped to protect it');
    }
    return {
      kind: 'outcome',
      outcome,
      appFiles: app.appFiles,
      sectionFingerprint: fingerprint,
      ...(app.configFiles === undefined ? {} : { configFiles: app.configFiles }),
    };
  } catch (error) {
    return thrownResult(error, app.appFiles);
  }
}
