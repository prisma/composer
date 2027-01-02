/**
 * The dev executor (local-dev spec § 6): events out through `onEvent`,
 * lifetime owned by the returned DevSession. Every converge lowers the app
 * against the local target and runs Alchemy's plan and apply in a new worker
 * thread, through the app's own install (`loadAppConvergeEntry`, ADR-0066), so
 * each converge imports the app as it is on disk. The operation
 * NEVER touches process signal handlers; the host does. Reached only by lazy
 * import from dev.ts: this module's static graph transitively loads alchemy's
 * provider tree, so the control entry must never import it statically.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Graph, ServiceNode } from '@internal/core';
import type { ContainerInstance, NamedSecrets, PrismaAppConfig } from '@internal/core/config';
import type { DevServer } from '@internal/core/deploy';
import {
  GRAPH_CHANGED_ERROR,
  nodeAddresses,
  ROOT_INPUT_UNREAD_ERROR,
  secretsKeys,
} from '@internal/core/deploy';
import type {
  DevPreflightResult,
  LocalTargetAttachment,
  LocalTargetDescriptor,
} from '@internal/core/local-target';
import { devEnvironmentDir, resolveLocalTargets } from '@internal/core/local-target';
import {
  type CliErrorEnvelope,
  CliStructuredError,
  InternalError,
  quotedList,
} from '@internal/foundation/errors';
import { notOk, ok, type Result } from '@internal/foundation/result';
import { loadAppConvergeEntry } from '../app-converge.ts';
import type { ConvergeFailureReason, ConvergeOutcome } from '../converge-in-process.ts';
import { reportedReasons } from '../deployment-summary.ts';
import { valueReadsSnapshot } from '../dev/value-reads-change.ts';
import { valueReadsChangeText } from '../dev/value-reads-change-text.ts';
import {
  authoringModuleTargets,
  startWatch,
  type WatchHandle,
  watchTargetsFrom,
} from '../dev/watch.ts';
import { failureReasonsText } from '../failure-reasons.ts';
import { type PipelineDeps, type PipelineResult, runPipeline } from '../pipeline.ts';
import { redactDevEvent, redactError, redactThrown, SecretRedaction } from '../redaction.ts';
import {
  refuseSecretsInPlainVariables,
  refuseSecretsInRootInput,
} from '../secret-as-plain-value.ts';
import { validateEnvironmentName } from '../validate-environment.ts';
import type { DevEvent, DevInput, DevSession, DevStep } from './dev.ts';
import { buildsSnapshot, contentHash, type DevConvergeResult } from './dev-converge.ts';
import { runDevConvergeInWorker } from './dev-converge-in-worker.ts';
import { claimDevEnvironmentName, requireDevEnvironmentName } from './dev-environment-name.ts';
import { withEmulatorRetry } from './emulator-retry.ts';
import {
  DEV_ENVIRONMENT,
  type ExtensionId,
  type OperationDeps,
  requireContainerForEnvironment,
  type ServiceEndpoint,
  toStructured,
} from './shared.ts';
import { interactionMessages, reportConvergeEvent, stepTracker } from './steps.ts';

/** `dir` as the process reports it once it changes to it, so the converge worker's directory matches; `dir` resolved when it does not exist. */
function realPath(dir: string): string {
  try {
    return fs.realpathSync(path.resolve(dir));
  } catch {
    return path.resolve(dir);
  }
}

function isDottedCode(code: string): code is `${string}.${string}` {
  return /^[^.]+\.[^.]/.test(code);
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * How many lines of a dev server's log the session shows when it starts
 * following it. The emulator clears the log on every fresh start, so these
 * are the current process's own startup lines (the framework's banner, a
 * compile error), written while `prisma dev` waited for it to listen.
 */
const DEV_SERVER_LOG_BACKLOG = 200;

async function mergedEndpoints(
  attachments: readonly LocalTargetAttachment[],
  devServers: Readonly<Record<string, DevServer>>,
): Promise<readonly ServiceEndpoint[]> {
  const lists = await Promise.all(attachments.map((a) => withEmulatorRetry(() => a.endpoints())));
  return lists.flat().map((endpoint) => {
    const server = devServers[endpoint.address];
    return server === undefined ? endpoint : { ...endpoint, devServer: server.display };
  });
}

/** Each service that runs a dev server, in graph order, with its node. */
function devServerNodes(
  graph: Graph,
  devServers: Readonly<Record<string, DevServer>>,
): readonly { readonly address: string; readonly node: ServiceNode; readonly server: DevServer }[] {
  const found: { address: string; node: ServiceNode; server: DevServer }[] = [];
  for (const { id, node } of graph.nodes) {
    const server = devServers[id];
    if (server !== undefined && node.kind === 'service') found.push({ address: id, node, server });
  }
  return found;
}

/**
 * The dev servers among `addresses` that `address` depends on, directly or through any other
 * node: a service that runs its artifact can't answer before the dev server it calls does.
 */
function devServersBehind(
  graph: Graph,
  address: string,
  addresses: ReadonlySet<string>,
): readonly string[] {
  const seen = new Set<string>([address]);
  const pending = [address];
  for (let at = pending.pop(); at !== undefined; at = pending.pop()) {
    for (const edge of graph.edges) {
      if (edge.kind !== 'dependency' || edge.to !== at || seen.has(edge.from)) continue;
      seen.add(edge.from);
      pending.push(edge.from);
    }
  }
  seen.delete(address);
  return [...seen].filter((id) => addresses.has(id));
}

/** How starting one dev server ended. */
type ServeOutcome =
  | { readonly kind: 'served' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'not-tried'; readonly failedDependencies: readonly string[] }
  | { readonly kind: 'interrupted' };

/** One error that names every dev server that failed, and apart from them those not tried because of it; undefined when none failed. */
function devServersFailure(
  outcomes: ReadonlyMap<string, ServeOutcome>,
): CliStructuredError | undefined {
  const failed: { address: string; error: CliStructuredError }[] = [];
  const notTried: string[] = [];
  for (const [address, outcome] of outcomes) {
    if (outcome.kind === 'failed') {
      failed.push({ address, error: toStructured('DEV.SERVICE_START_FAILED', outcome.error) });
    }
    if (outcome.kind === 'not-tried') {
      notTried.push(`- "${address}", which depends on ${quotedList(outcome.failedDependencies)}`);
    }
  }
  const [first] = failed;
  if (first === undefined) return undefined;
  if (failed.length === 1 && notTried.length === 0) return first.error;
  const { code, why, fix } = first.error;
  const text = [
    failed.length === 1 ? 'A dev server failed:' : `${String(failed.length)} dev servers failed:`,
    ...failed.map(({ address, error }) => `- "${address}": ${error.message}`),
    ...(notTried.length > 0
      ? ['Not tried, because a dev server they depend on failed:', ...notTried]
      : []),
  ].join('\n');
  return failed.every(({ error }) => error.code === code)
    ? new CliStructuredError(code, text, {
        ...(why === undefined ? {} : { why }),
        ...(fix === undefined ? {} : { fix }),
      })
    : new CliStructuredError('DEV.SERVICE_START_FAILED', text);
}

function devServerUnsupported(
  address: string,
  what: string,
  extension: string,
): CliStructuredError {
  return new CliStructuredError(
    'DEV.DEV_SERVER_UNSUPPORTED',
    `service "${address}" runs a dev server but ${what} — update ${extension}`,
    { meta: { address } },
  );
}

/**
 * ADR-0056's two capability checks, before anything converges: the service's
 * descriptor must be able to lower it without an artifact (`reserve`), and its
 * target's local attachment must be able to run the command (`serve`).
 */
function assertDevServersSupported(
  graph: Graph,
  devServers: Readonly<Record<string, DevServer>>,
  config: PrismaAppConfig,
  attachments: ReadonlyMap<ExtensionId, LocalTargetAttachment>,
): void {
  for (const { address, node } of devServerNodes(graph, devServers)) {
    const descriptor = config.extensions.find((e) => e.id === node.extension)?.nodes[node.type];
    if (descriptor?.kind === 'service' && descriptor.reserve === undefined) {
      throw devServerUnsupported(
        address,
        `its descriptor (${node.extension}/${node.type}) has no \`reserve\` step`,
        node.extension,
      );
    }
    if (attachments.get(node.extension)?.serve === undefined) {
      throw devServerUnsupported(
        address,
        "its target's local attachment has no `serve`",
        node.extension,
      );
    }
  }
}

function sameValues(started: PipelineResult, now: PipelineResult): boolean {
  return (
    isDeepStrictEqual(started.configuration, now.configuration) &&
    isDeepStrictEqual(started.secrets, now.secrets)
  );
}

function isDevPreflightResult(value: unknown): value is DevPreflightResult {
  if (typeof value !== 'object' || value === null) return false;
  if (!('payload' in value) || !('plainVariableText' in value)) return false;
  const { payload, plainVariableText } = value;
  return (
    (payload === undefined || typeof payload === 'string') &&
    typeof plainVariableText === 'object' &&
    plainVariableText !== null &&
    Object.values(plainVariableText).every((text) => typeof text === 'string')
  );
}

const olderLocalTargetError = (id: string): Error =>
  new Error(
    `The extension "${id}" returned a dev preflight result prisma dev cannot read: its local target was built for an older @prisma/composer. Upgrade "${id}" to a version built for the @prisma/composer this app uses.`,
  );

/** The app secrets under the graph's secrets keys, each with text, for the local providers. In memory only. */
function namedSecrets(current: PipelineResult): NamedSecrets {
  const named: Record<string, string> = {};
  for (const key of secretsKeys(current.graph)) {
    const text = current.secrets[key];
    if (text !== undefined && text !== '') named[key] = text;
  }
  return named;
}

type FailedConverge = Exclude<ConvergeOutcome, { readonly kind: 'applied' | 'interrupted' }>;

/** A structured error's text with its why and fix after it, as dev reports a rebuild that failed on one. */
function withHelp(error: CliErrorEnvelope): string {
  return [error.summary, error.why, error.fix].filter((line) => line !== undefined).join('\n');
}

/** The structured error a converge worker raised, rebuilt from its envelope; undefined when its code is not a dotted code. */
function fromEnvelope(error: CliErrorEnvelope): CliStructuredError | undefined {
  if (!isDottedCode(error.code)) return undefined;
  return new CliStructuredError(error.code, error.summary, {
    severity: error.severity,
    ...(error.why === undefined ? {} : { why: error.why }),
    ...(error.fix === undefined ? {} : { fix: error.fix }),
    ...(error.where === undefined ? {} : { where: error.where }),
    ...(error.meta === undefined ? {} : { meta: error.meta }),
    ...(error.docsUrl === undefined ? {} : { docsUrl: error.docsUrl }),
  });
}

type ConvergeFailure = {
  readonly code: 'DEV.CONVERGE_FAILED' | 'DEV.CONVERGE_RUNNING' | 'DEV.WORKER_THREAD';
  readonly message: string;
  readonly reasons: readonly ConvergeFailureReason[];
};

/** How a rebuild reports a structured error its worker raised before the converge began. */
function errorFailure(
  error: CliErrorEnvelope,
  redact: (text: string) => string,
  lookupKept: boolean,
): ConvergeFailure {
  return {
    code: 'DEV.CONVERGE_FAILED',
    message: lookupKept ? `${redact(withHelp(error))}\n${LOOKUP_KEPT}` : redact(withHelp(error)),
    reasons: [{ tag: error.code, message: redact(error.summary) }],
  };
}

/** The code and text a converge that failed or was refused settles as. */
function convergeFailure(
  outcome: FailedConverge,
  redact: (text: string) => string,
): {
  readonly code: 'DEV.CONVERGE_FAILED' | 'DEV.CONVERGE_RUNNING' | 'DEV.WORKER_THREAD';
  readonly message: string;
  readonly reasons: readonly ConvergeFailureReason[];
} {
  if (outcome.kind === 'refused') {
    return outcome.reason === 'already-running'
      ? {
          code: 'DEV.CONVERGE_RUNNING',
          message: 'Another converge is already running in this process.',
          reasons: [],
        }
      : {
          code: 'DEV.WORKER_THREAD',
          message:
            "dev's converge cannot run: dev was called from a thread that cannot change the process's working directory to its cwd.",
          reasons: [],
        };
  }
  const rootInputUnread = rootInputUnreadReason(outcome);
  const reasons = reportedReasons(outcome.reasons, redact);
  return {
    code: 'DEV.CONVERGE_FAILED',
    message: outcome.reasons.some(({ tag }) => tag === GRAPH_CHANGED_ERROR)
      ? NODES_CHANGED
      : rootInputUnread !== undefined
        ? `${ROOT_INPUT_CHANGED}\n${redact(rootInputUnread.message)}`
        : failureReasonsText(reasons),
    reasons,
  };
}

function rootInputUnreadReason(outcome: FailedConverge): ConvergeFailureReason | undefined {
  return outcome.kind === 'refused'
    ? undefined
    : outcome.reasons.find(({ tag }) => tag === ROOT_INPUT_UNREAD_ERROR);
}

const LOOKUP_KEPT =
  'The directory this import names has an `index.ts` now, but Bun keeps a failed lookup of a directory import for as long as the process runs. Restart `prisma dev` to load it.';

const NODES_CHANGED =
  'The app now has a node added or removed. A running `prisma dev` keeps the nodes it started with, so restart `prisma dev` to apply the change.';

const ROOT_INPUT_CHANGED =
  "The app's root now passes on a field of its input that dev did not read when it started, so the field has no value here. Restart `prisma dev` to apply the change.";

const CHANGE_TEXT = {
  section: "The `deploy` section's extensions, state store, entry or adapters changed",
  nodes: 'A node was added to or removed from the app',
  build: "A service's build changed",
} as const;

const CHANGED_WHILE_STARTING =
  'An app file was edited after dev loaded it, or a module body builds a different graph each time.';

const DEV_PLAIN =
  'prisma dev hands every plain value to the local services as plain configuration, and never hands a secret that way.';

const REFUSAL_HELP = {
  'DEV.CONVERGE_RUNNING': {
    why: "A converge sets the process's environment and working directory while Alchemy runs, so two cannot overlap.",
    fix: 'Wait for the other converge to finish, or run dev in its own process.',
  },
  'DEV.WORKER_THREAD': {
    why: "Each dev converge runs in a worker thread with the process's working directory set to dev's cwd, because Alchemy reads `.env` and keeps `.alchemy` there. Only the main thread can change the process's working directory.",
    fix: "Call dev from the main thread, or with the process's working directory as its cwd.",
  },
} as const;

/** Runs the full dev pipeline; resolves to a running session or a structured failure. */
export async function executeDev(
  input: DevInput,
  deps: OperationDeps,
  cwd: string,
): Promise<Result<DevSession, CliStructuredError>> {
  const redaction = deps.redaction ?? new SecretRedaction(process.env);
  try {
    const result = await executeDevInner(input, deps, realPath(cwd), redaction);
    return result.ok ? result : notOk(redactError(result.failure, redaction));
  } catch (error) {
    throw redactThrown(error, redaction);
  }
}

async function executeDevInner(
  input: DevInput,
  deps: OperationDeps,
  cwd: string,
  redaction: SecretRedaction,
): Promise<Result<DevSession, CliStructuredError>> {
  if (process.platform === 'win32') {
    return notOk(
      new CliStructuredError(
        'DEV.PLATFORM_UNSUPPORTED',
        'local dev is not supported on Windows yet.',
      ),
    );
  }

  const { onEvent } = input;
  const environment = input.environment ?? DEV_ENVIRONMENT;
  const devDir = path.join(cwd, devEnvironmentDir(environment));

  let pipeline: Awaited<ReturnType<typeof runPipeline>>;
  // Read before the pipeline loads the file, so an edit made while dev starts is a change.
  let startedConfig: string | undefined;
  let resolved: ReadonlyMap<string, LocalTargetDescriptor>;
  // The app definition files: every app file the entry import loaded, and
  // each service's authoring module.
  let definitionFiles: readonly string[];
  const containers = new Map<ExtensionId, ContainerInstance>();
  const preflightPayloads = new Map<ExtensionId, string>();
  const plainVariableText: Record<string, string> = {};
  // Each participating extension's view of the running app, made before the
  // first converge so a target that cannot run a dev server fails first.
  const attachmentsById = new Map<ExtensionId, LocalTargetAttachment>();

  // A host onEvent that throws is the host's bug, but it must not kill the
  // session's own control flow — above all it must never prevent `closed`
  // from settling, and a throw inside the fire-and-forget watch callback
  // would be an unhandled rejection killing the process.
  const emit = (event: DevEvent): void => {
    try {
      onEvent?.(redactDevEvent(event, redaction));
    } catch {
      // Swallowed: rendering is the host's; its failures are not the session's.
    }
  };

  try {
    validateEnvironmentName(environment);
    // The shared prefix (pipeline.ts): entry load, Load, registry coverage,
    // name resolution, assemble.
    const pipelineDeps: PipelineDeps = {
      runAssembler: deps.runAssembler,
      devServers: true,
      readSecrets: true,
      redaction,
    };
    startedConfig = contentHash(path.resolve(cwd, input.config.file));
    pipeline = await runPipeline(
      input.entry,
      input.name,
      environment,
      cwd,
      input.config,
      pipelineDeps,
    );
    const { graph, name } = pipeline;
    const config = pipeline.configSource.value;
    definitionFiles = [
      ...new Set([
        pipeline.configSource.file,
        ...pipeline.app.files,
        ...authoringModuleTargets(pipeline.app.path, graph).flatMap((target) => target.paths),
      ]),
    ];

    // Lowering and Alchemy run from the app's own install, in the converge
    // worker. Loading it here first refuses a missing or mismatched install
    // before anything local is created.
    if (deps.runDevConverge === undefined) {
      await loadAppConvergeEntry(path.dirname(pipeline.configSource.file));
    }

    // Dev-capability check — resolve every non-build-only extension's lazy
    // `localTarget` thunk ONCE (ADR-0041's lazy reference); its pinned error
    // is structured at origin in core (DEV.TARGET_UNSUPPORTED), and build-only
    // extensions are exempt inside it. Every subsequent hook call runs off
    // this resolved map.
    resolved = await resolveLocalTargets(config);

    // Containers — purely local, resolved before anything else can fail.
    for (const [id, dev] of resolved) {
      let container: ContainerInstance;
      try {
        container = await dev.container.ensure({ appName: name, environment });
      } catch (error) {
        throw toStructured('DEV.CONTAINER_FAILED', error);
      }
      requireContainerForEnvironment('dev', id, dev.container, container, environment);
      containers.set(id, container);
    }

    requireDevEnvironmentName(devDir, environment);

    // `--fresh`: teardown every participant's dev instance, then continue cold.
    if (input.fresh === true) {
      for (const [id, dev] of resolved) {
        if (dev.teardown === undefined) continue;
        try {
          await dev.teardown({ container: containers.get(id), environment });
        } catch (error) {
          throw toStructured('DEV.TEARDOWN_FAILED', error);
        }
      }
    }

    // Preflight — always (dev has no deploy/destroy split).
    for (const [id, dev] of resolved) {
      if (dev.preflight === undefined) continue;
      try {
        const found: unknown = await dev.preflight({
          graph,
          container: containers.get(id),
          environment,
          configuration: pipeline.configuration,
          secrets: pipeline.secrets,
          warn: (message) => emit({ kind: 'target-warning', message }),
        });
        if (!isDevPreflightResult(found)) throw olderLocalTargetError(id);
        if (found.payload !== undefined) preflightPayloads.set(id, found.payload);
        Object.assign(plainVariableText, found.plainVariableText);
      } catch (error) {
        throw toStructured('DEV.PREFLIGHT_FAILED', error);
      }
    }

    // Emulators — ensure the daemons this topology's node kinds need, and their per-node state.
    for (const [id, dev] of resolved) {
      if (dev.emulators === undefined) continue;
      try {
        await dev.emulators({ graph, container: containers.get(id), devDir });
      } catch (error) {
        throw toStructured('DEV.EMULATOR_FAILED', error);
      }
    }

    for (const [id, dev] of resolved) {
      try {
        attachmentsById.set(id, await dev.attach({ container: containers.get(id), devDir }));
      } catch (error) {
        throw toStructured('DEV.ATTACH_FAILED', error);
      }
    }

    // ADR-0056: say which services run a dev server, and refuse one that
    // cannot, before anything converges.
    const { devServers } = pipeline.assembled;
    assertDevServersSupported(graph, devServers, config, attachmentsById);
    for (const { address, server } of devServerNodes(graph, devServers)) {
      emit({ kind: 'dev-server', address, command: server.display, cwd: server.cwd });
    }
  } catch (error) {
    // Every user-surfaced failure above is structured at its origin or by a
    // site-specific wrap; a non-structured error here is a bug (rule 6).
    if (CliStructuredError.is(error)) return notOk(error);
    throw error;
  }

  const redact = (text: string): string => redaction.redact(text);
  const runDevConverge = deps.runDevConverge ?? runDevConvergeInWorker;
  const startReads = valueReadsSnapshot(pipeline.graph);
  let startFingerprint: string | undefined;
  const steps = stepTracker<DevStep>(
    (step) => (step.name === 'converge' ? step.id : `${step.converge}:${step.resourceId}`),
    emit,
  );

  /**
   * Lowers `current` against the local target and plans and applies it in a
   * worker thread, as the step `id`. The worker, and every step it opened, end
   * before this returns.
   */
  const converge = async (
    current: PipelineResult,
    signal: AbortSignal | undefined,
    id: string,
  ): Promise<DevConvergeResult> => {
    refuseSecretsInRootInput(current.graph.appConfigurationRead, redaction.knownSecrets, DEV_PLAIN);
    refuseSecretsInPlainVariables(plainVariableText, redaction.knownSecrets, DEV_PLAIN);
    try {
      claimDevEnvironmentName(devDir, environment);
    } catch (error) {
      throw toStructured('DEV.ENVIRONMENT_WRITE_FAILED', error);
    }
    if (current.graph.root.node.kind !== 'module') {
      throw new InternalError('runPipeline admitted a root that is not a module');
    }
    steps.start({ name: 'converge', id });
    const result = await lowerAndConverge(current, signal, id);
    steps.closeOpen(
      result.kind === 'outcome' && result.outcome.kind === 'applied' ? 'ok' : 'failed',
    );
    return result;
  };

  const lowerAndConverge = async (
    current: PipelineResult,
    signal: AbortSignal | undefined,
    id: string,
  ): Promise<DevConvergeResult> => {
    const output = interactionMessages(steps, redaction);
    try {
      return await runDevConverge(
        {
          configFile: current.configSource.file,
          entry: current.app.from === 'entry' ? current.app.path : undefined,
          appDir: path.dirname(current.configSource.file),
          cwd,
          name: current.name,
          environment,
          appConfigurationRead: current.graph.appConfigurationRead,
          bundles: Object.fromEntries(
            Object.entries(current.assembled.bundles).map(([address, { dir, entry }]) => [
              address,
              { dir, entry },
            ]),
          ),
          unassembled: Object.keys(current.assembled.devServers),
          containers: Object.fromEntries(
            [...containers].map(([extension, container]) => [extension, container.serialize()]),
          ),
          preflightPayloads: Object.fromEntries(preflightPayloads),
          devDir,
          plainVariableText,
          namedSecrets: namedSecrets(current),
          nodeAddresses: nodeAddresses(pipeline.graph),
          valueReads: startReads,
          builds: buildsSnapshot(current.graph),
          sectionFingerprint: startFingerprint,
        },
        {
          onEvent: (event) =>
            reportConvergeEvent(
              steps,
              event,
              redact,
              (resource): DevStep => ({
                name: 'apply-resource',
                converge: id,
                ...resource,
              }),
            ),
          output: (text) => output.push(text),
        },
        signal,
      );
    } finally {
      output.end();
    }
  };

  // A failed first converge can leave some services started; the session never began, so stop them.
  const stopStartedServices = async (): Promise<void> => {
    for (const attachment of attachmentsById.values()) {
      try {
        await attachment.stopApp();
      } catch {
        // Best effort: the converge failure is the error to report.
      }
    }
  };

  /**
   * ADR-0056's serve step: run every dev server on its service's instance.
   * They start together, each once the dev servers it depends on accept
   * connections. The emulator decides whether anything restarts; a restart is
   * reported through `onRestarted`. Every start has settled when this returns
   * or throws, so what the caller stops next stays stopped. Once `signal` is
   * aborted, no further one starts.
   */
  const serveDevServers = async (
    graph: Graph,
    devServers: Readonly<Record<string, DevServer>>,
    signal: AbortSignal | undefined,
    onRestarted?: (address: string, server: DevServer) => void,
  ): Promise<void> => {
    const nodes = devServerNodes(graph, devServers);
    const addresses = new Set(nodes.map(({ address }) => address));
    const serveOne = async (
      { address, node, server }: (typeof nodes)[number],
      dependencies: readonly (readonly [string, Promise<ServeOutcome>])[],
    ): Promise<ServeOutcome> => {
      const failedDependencies: string[] = [];
      for (const [dependency, outcome] of dependencies) {
        if ((await outcome).kind === 'failed') failedDependencies.push(dependency);
      }
      if (failedDependencies.length > 0) return { kind: 'not-tried', failedDependencies };
      if (signal?.aborted === true) return { kind: 'interrupted' };
      try {
        const attachment = attachmentsById.get(node.extension);
        if (attachment?.serve === undefined) {
          throw devServerUnsupported(
            address,
            "its target's local attachment has no `serve`",
            node.extension,
          );
        }
        const serve = attachment.serve.bind(attachment);
        const { restarted } = await withEmulatorRetry(() =>
          serve({
            address,
            node,
            server,
            configuration: pipeline.configuration,
            secrets: pipeline.secrets,
          }),
        );
        if (restarted) onRestarted?.(address, server);
        return { kind: 'served' };
      } catch (error) {
        return { kind: 'failed', error };
      }
    };

    // `nodes` is in dependency order and Load refuses a circle, so each
    // dependency's start is already in the map.
    const starts = new Map<string, Promise<ServeOutcome>>();
    for (const entry of nodes) {
      const dependencies = devServersBehind(graph, entry.address, addresses).flatMap((id) => {
        const start = starts.get(id);
        return start === undefined ? [] : [[id, start] as const];
      });
      starts.set(entry.address, serveOne(entry, dependencies));
    }
    const outcomes = new Map<string, ServeOutcome>();
    for (const [address, start] of starts) outcomes.set(address, await start);

    const failure = devServersFailure(outcomes);
    if (failure !== undefined) throw failure;
    if ([...outcomes.values()].some(({ kind }) => kind === 'interrupted')) {
      throw new CliStructuredError(
        'DEV.INTERRUPTED',
        'dev was interrupted while the dev servers started.',
        { why: 'It started no further dev server.', fix: 'Run dev again.' },
      );
    }
  };

  // Inside the try: a stray `.prisma-composer` FILE must come back as a
  // failure result, not a rejection out of dev().
  let firstResult: DevConvergeResult;
  try {
    firstResult = await converge(pipeline, input.signal, 'dev.converge');
  } catch (error) {
    await stopStartedServices();
    if (CliStructuredError.is(error)) return notOk(error);
    throw error;
  }
  if (firstResult.kind === 'value-reads-changed') {
    await stopStartedServices();
    return notOk(
      new CliStructuredError(
        'DEV.CHANGED_WHILE_STARTING',
        `The platform variables the app reads changed while dev started: ${valueReadsChangeText(firstResult.change)}.`,
        {
          why: CHANGED_WHILE_STARTING,
          fix: 'Run dev again.',
        },
      ),
    );
  }
  if (firstResult.kind === 'config-changed') {
    await stopStartedServices();
    return notOk(
      new CliStructuredError(
        'DEV.CHANGED_WHILE_STARTING',
        `${CHANGE_TEXT[firstResult.reason]} while dev started.`,
        { why: CHANGED_WHILE_STARTING, fix: 'Run dev again.' },
      ),
    );
  }
  if (firstResult.kind === 'error') {
    await stopStartedServices();
    return notOk(
      fromEnvelope(firstResult.error) ??
        new CliStructuredError(
          'DEV.CONVERGE_FAILED',
          `The app could not be converged.\n${redact(withHelp(firstResult.error))}`,
          {
            meta: {
              reasons: [{ tag: firstResult.error.code, message: firstResult.error.summary }],
            },
          },
        ),
    );
  }
  const first = firstResult.outcome;
  startFingerprint = firstResult.sectionFingerprint;
  if (first.kind === 'interrupted') {
    await stopStartedServices();
    return notOk(
      new CliStructuredError('DEV.INTERRUPTED', 'dev was interrupted while it converged.', {
        why: 'It stopped while Alchemy planned or applied the app. Resources it had already changed stay as they are.',
        fix: 'Run dev again to finish.',
      }),
    );
  }
  if (first.kind !== 'applied') {
    await stopStartedServices();
    const rootInputUnread = rootInputUnreadReason(first);
    if (rootInputUnread !== undefined) {
      return notOk(
        new CliStructuredError(
          'DEV.CONVERGE_FAILED',
          `The app could not be converged.\n${redact(rootInputUnread.message)}`,
          {
            why: CHANGED_WHILE_STARTING,
            fix: 'Run dev again.',
            meta: {
              reasons: [{ tag: rootInputUnread.tag, message: redact(rootInputUnread.message) }],
            },
          },
        ),
      );
    }
    const failure = convergeFailure(first, redact);
    return notOk(
      failure.code === 'DEV.CONVERGE_FAILED'
        ? new CliStructuredError(
            failure.code,
            `The app could not be converged.\n${failure.message}`,
            { meta: { reasons: failure.reasons } },
          )
        : new CliStructuredError(failure.code, failure.message, REFUSAL_HELP[failure.code]),
    );
  }

  // Attach: start every stopped service that runs its artifact (session resume —
  // a no-op converge cannot restart what a previous session's Ctrl-C stopped),
  // then the dev servers, then report the front door. On ANY failure before the session is handed over — a partial
  // startServices, the endpoint merge, watch setup — put the machine back the
  // way a previous Ctrl-C left it: stop the watcher (if it started) and every
  // service that started, THEN surface the failure. A session that never began
  // must not leave anything half-running.
  const attachments: LocalTargetAttachment[] = [...attachmentsById.values()];
  const started: LocalTargetAttachment[] = [];
  let watch: WatchHandle | undefined;
  // Ends the inline following of dev servers' output when the session stops.
  const following = new AbortController();
  const stopBeforeExit = (): void => {
    for (const attachment of attachments) attachment.stopAppBeforeExit?.();
  };
  // Interrupts a rebuild's converge, and its serve step, when the session stops.
  const stopController = new AbortController();
  const convergeSignal = stopController.signal;
  // Which services have a dev server now. The resume below must not start their
  // stored artifact first: a service that gained one since the last session still
  // has the artifact it ran before, and starting that can fail the whole session
  // before `serve` is reached.
  const devServerAddresses = devServerNodes(pipeline.graph, pipeline.assembled.devServers).map(
    ({ address }) => address,
  );
  try {
    for (const attachment of attachments) {
      // Recorded BEFORE the call: startServices can start some services and
      // then throw, and a partially-started attachment must be rolled back by
      // the catch below too (stopApp failures are already swallowed
      // there, so stopping a never-started attachment is harmless).
      started.push(attachment);
      try {
        await withEmulatorRetry(() => attachment.startServices({ devServerAddresses }));
      } catch (error) {
        throw toStructured('DEV.SERVICE_START_FAILED', error);
      }
    }
    // Dev servers run on their instances once the converge and the resume
    // are done, so the environment they are given is the converged one.
    await serveDevServers(pipeline.graph, pipeline.assembled.devServers, input.signal);
    let endpoints: readonly ServiceEndpoint[];
    try {
      endpoints = await mergedEndpoints(attachments, pipeline.assembled.devServers);
    } catch (error) {
      throw toStructured('DEV.ATTACH_FAILED', error);
    }
    emit({ kind: 'ready', endpoints });
    if (input.detach === true) {
      const closed = Promise.resolve();
      return ok({ endpoints, stop: () => closed, closed });
    }
    // Ctrl-C under `npm run` delivers SIGINT twice, once from the terminal and
    // once forwarded by npm, and the CLI engine exits at once on the second,
    // before stop() can finish. Stopping again on exit closes that gap.
    process.once('exit', stopBeforeExit);

    // The foreground session shows what its dev servers write, prefixed with
    // the address; services that run artifacts are not streamed (ADR-0056).
    for (const [id, attachment] of attachmentsById) {
      const addresses = devServerNodes(pipeline.graph, pipeline.assembled.devServers)
        .filter(({ node }) => node.extension === id)
        .map(({ address }) => address);
      if (addresses.length === 0) continue;
      void (async () => {
        try {
          for await (const { service, line } of attachment.logs(following.signal, {
            tail: DEV_SERVER_LOG_BACKLOG,
            addresses,
          })) {
            emit({ kind: 'dev-server-output', address: service, line });
          }
        } catch {
          // Following is a view: losing it never ends the session.
        }
      })();
    }

    // Watch loop until the session is stopped: rebuild → re-assemble →
    // re-converge; a converge failure keeps the running app and keeps watching.
    // An edit to an app definition file rebuilds too: each converge runs in a
    // new worker thread, which imports the app as it is on disk.
    const bundleWatch = watchTargetsFrom(pipeline.assembled.bundles);
    const watchedDefinitions = new Set([...definitionFiles, ...firstResult.appFiles]);
    const definitionTargets = (files: Iterable<string>) =>
      [...files].map((file) => ({ address: pipeline.graph.root.id, paths: [file] }));
    const targets = [...bundleWatch.targets, ...definitionTargets(watchedDefinitions)];
    for (const address of bundleWatch.unwatchable) {
      emit({ kind: 'unwatchable', address });
    }

    let stopping = false;
    let rebuilds = 0;
    let converging: Promise<DevConvergeResult> | undefined;
    // App files a rebuild's import loaded that no watch covered yet, each watched from then on.
    const laterWatches: WatchHandle[] = [];
    const watchNewAppFiles = (files: readonly string[]): void => {
      const added = files.filter((file) => !watchedDefinitions.has(file));
      if (added.length === 0 || stopping) return;
      for (const file of added) watchedDefinitions.add(file);
      laterWatches.push(watchFiles(definitionTargets(added), onChange, onWatchError));
    };
    const watchDeps: PipelineDeps = {
      runAssembler: deps.runAssembler,
      devServers: true,
      readSecrets: true,
      redaction,
    };
    const watchFiles = deps.watch ?? startWatch;
    const onWatchError = (error: unknown): void =>
      emit({ kind: 'watch-error', message: failureMessage(error) });
    const configFile = pipeline.configSource.file;
    let configChanged = false;
    let valuesChanged = false;
    let readsChanged = false;
    // Files only the config loaded: an option set in one cannot be compared, so any edit restarts.
    const configHashes = new Map<string, string | undefined>([
      ...Object.entries(firstResult.configFiles ?? {}),
      [path.resolve(cwd, configFile), startedConfig],
    ]);
    // Read on every event: a build watch on a directory that contains the file can fire first.
    const paused = (): boolean => {
      if (configChanged || valuesChanged || readsChanged) return true;
      const changed = [...configHashes].find(([file, hash]) => contentHash(file) !== hash)?.[0];
      if (changed === undefined) return false;
      configChanged = true;
      emit({ kind: 'config-changed', file: configFile, reason: 'file', changed });
      return true;
    };
    // The whole rebuild is inside one try/catch: it runs fire-and-forget, so
    // anything escaping it would be an unhandled rejection killing the
    // process — the exact opposite of "a converge failure keeps the running
    // app and keeps watching".
    const rebuild = async (): Promise<void> => {
      try {
        const rePipeline = await runPipeline(
          input.entry,
          input.name,
          environment,
          cwd,
          input.config,
          watchDeps,
        );
        if (stopping) return;
        if (!sameValues(pipeline, rePipeline)) {
          if (!valuesChanged) emit({ kind: 'values-changed' });
          valuesChanged = true;
          return;
        }
        rebuilds += 1;
        converging = converge(rePipeline, convergeSignal, `dev.rebuild.${String(rebuilds)}`);
        const result = await converging.finally(() => {
          converging = undefined;
        });
        watchNewAppFiles(result.appFiles);
        if (result.kind === 'config-changed') {
          if (!configChanged)
            emit({ kind: 'config-changed', file: configFile, reason: result.reason });
          configChanged = true;
          return;
        }
        if (result.kind === 'value-reads-changed') {
          if (!readsChanged) emit({ kind: 'value-reads-changed', ...result.change });
          readsChanged = true;
          return;
        }
        if (result.kind === 'error') {
          emit({
            kind: 'converge-failed',
            ...errorFailure(result.error, redact, result.lookupKept === true),
          });
          return;
        }
        const { outcome } = result;
        if (outcome.kind === 'interrupted') return;
        if (outcome.kind !== 'applied') {
          emit({ kind: 'converge-failed', ...convergeFailure(outcome, redact) });
          return;
        }
        if (stopping) return;
        // A converge can move what a dev server's environment holds (a
        // dependency's port, a rotated key); the emulator restarts it then.
        await serveDevServers(
          rePipeline.graph,
          rePipeline.assembled.devServers,
          convergeSignal,
          (address, server) =>
            emit({ kind: 'dev-server-restarted', address, command: server.display }),
        );
        emit({
          kind: 'ready',
          endpoints: await mergedEndpoints(attachments, rePipeline.assembled.devServers),
        });
      } catch (error) {
        // The stop ends dev servers that are still starting; that is no failure.
        if (stopping) return;
        emit({ kind: 'rebuild-failed', message: failureMessage(error) });
      }
    };
    // One rebuild at a time: a rebuild rewrites every service's artifact
    // directory, which the previous rebuild's converge may still be reading,
    // and one process runs one converge at a time. Changes during a rebuild
    // coalesce into one more after it.
    let rebuilding: Promise<void> | undefined;
    let changedDuringRebuild = false;
    const rebuildUntilSettled = async (): Promise<void> => {
      do {
        changedDuringRebuild = false;
        await rebuild();
      } while (changedDuringRebuild && !stopping && !paused());
      rebuilding = undefined;
    };
    function onChange(): void {
      if (stopping || paused()) return;
      if (rebuilding !== undefined) {
        changedDuringRebuild = true;
        return;
      }
      rebuilding = rebuildUntilSettled();
    }
    watch = watchFiles(targets, onChange, onWatchError);
    // A rebuild finishing before the OS-level watches attach would otherwise
    // be missed entirely — wait until watching is real before handing over.
    const startedWatch = watch;
    await watch.ready;
    paused();

    let resolveClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const stop = (): Promise<void> => {
      if (!stopping) {
        stopping = true;
        emit({ kind: 'stopping' });
        stopController.abort();
        following.abort();
        startedWatch.stop();
        for (const later of laterWatches) later.stop();
        input.signal?.removeEventListener('abort', stopOnAbort);
        void (async () => {
          // A converge still running is interrupted above, and its worker
          // ends before the services stop. A rebuild still in its pipeline
          // returns before it converges.
          await converging?.catch(() => undefined);
          // A service that refuses to stop is surfaced, not swallowed —
          // teardown continues, `stopped` still fires, `closed` still settles.
          for (const attachment of attachments) {
            try {
              await attachment.stopApp();
            } catch (error) {
              emit({ kind: 'stop-error', message: failureMessage(error) });
            }
          }
          process.off('exit', stopBeforeExit);
          emit({ kind: 'stopped' });
          resolveClosed();
        })();
      }
      return closed;
    };

    // An aborted `signal` stops the session, as `stop()` does.
    function stopOnAbort(): void {
      void stop();
    }
    if (input.signal?.aborted === true) void stop();
    else input.signal?.addEventListener('abort', stopOnAbort, { once: true });

    const session: DevSession = { endpoints, stop, closed };
    return ok(session);
  } catch (error) {
    // Cleanup runs whatever the error's shape; only structured failures come
    // back as values — a non-structured escape is a bug and throws (rule 6).
    following.abort();
    process.off('exit', stopBeforeExit);
    watch?.stop();
    await Promise.all(started.map((a) => a.stopApp().catch(() => undefined)));
    if (CliStructuredError.is(error)) return notOk(error);
    throw error;
  }
}
