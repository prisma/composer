/**
 * Runs a lowered stack's plan and apply in this process through Alchemy's
 * programmatic API (`alchemy/Alchemist`). Alchemy's typed events and log
 * lines come back as {@link ConvergeEvent}s, and what Alchemy writes to the
 * terminal itself goes to the request's `output`, so the caller renders
 * progress in its own format.
 *
 * Published as `@prisma/composer/internal/converge`: the CLI loads it from
 * the app's install, so it runs on the app's copy of alchemy and effect.
 */
import { isMainThread } from 'node:worker_threads';
import { type lower, wrappedProviderError } from '@internal/core/deploy';
import { isStructuredError } from '@internal/foundation/errors';
import * as Alchemist from 'alchemy/Alchemist';
import * as Interaction from 'alchemy/Interaction';
import { recordOf } from 'alchemy/Util/LogRecord';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Logger from 'effect/Logger';
import { convergeRunning, holdingConvergeProcess } from './converge-process.ts';

/** What `lower()` returns: the stack value `Alchemist.plan` takes. */
export type LoweredStack = ReturnType<typeof lower>;

/** Where a resource is in its apply. `pending` is planned but not yet touched. */
export type ResourcePhase = 'pending' | 'running' | 'done' | 'failed';

export type ConvergeEvent =
  | {
      readonly kind: 'resource';
      readonly fqn: string;
      readonly resourceType: string;
      /** Alchemy's own status word, such as `creating` or `updated`. */
      readonly status: string;
      readonly phase: ResourcePhase;
      readonly message?: string | undefined;
    }
  | {
      readonly kind: 'log';
      readonly severity: 'info' | 'warn' | 'verbose';
      readonly text: string;
    };

export interface ConvergeRequest {
  readonly operation: 'deploy' | 'destroy';
  readonly stack: LoweredStack;
  readonly stage: string;
  /** The directory Alchemy runs in: where it reads `.env` and keeps `.alchemy`. */
  readonly cwd: string;
  /** Set in `process.env` while Alchemy plans and applies, and restored after; `undefined` removes the variable for that time. Alchemy reads its configuration only from there. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal | undefined;
  readonly onEvent?: ((event: ConvergeEvent) => void) | undefined;
  /** Receives what Alchemy writes to the terminal itself. A throw from it is ignored. Absent means stderr. */
  readonly output?: ((text: string) => void) | undefined;
}

/**
 * A next action as data, in the shape of the CLI engine's `NextAction` (`@prisma/cli-engine/protocol`).
 * Declared here so the published types name no engine package; `converge-contract.test-d.ts`
 * keeps it identical to the engine's.
 */
/** The kinds of next action the CLI engine's protocol knows. */
export const NEXT_ACTION_KINDS = [
  'run-command',
  'open-url',
  'user-choice',
  'edit-file',
  'done',
] as const;

export interface ConvergeNextAction {
  readonly kind: (typeof NEXT_ACTION_KINDS)[number];
  readonly label: string;
  readonly command?: string;
  readonly commands?: readonly string[];
  /** The address an `open-url` action sends the user to. */
  readonly url?: string;
  readonly reason?: string;
}

/**
 * One error a failed converge ended with: the error's tag or class name, and its message.
 * When the error was structured, it also carries the structured fields, whatever product
 * its code belongs to. Plain data, so it survives a worker thread and a JSON file.
 */
export interface ConvergeFailureReason {
  readonly tag: string;
  readonly message: string;
  readonly code?: string;
  readonly summary?: string;
  readonly why?: string;
  readonly fix?: string;
  readonly nextActions?: readonly ConvergeNextAction[];
  readonly docsUrl?: string;
  /** The structured error this one was caused by. */
  readonly cause?: ConvergeFailureReason;
}

export type ConvergeOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'failed'; readonly reasons: readonly ConvergeFailureReason[] }
  /** Nothing ran: another converge holds this process's environment and working directory, or this is a worker thread that cannot change directory. */
  | { readonly kind: 'refused'; readonly reason: 'already-running' | 'worker-thread' };

/** Plans and applies a lowered stack. The deploy executor's default is {@link convergeInProcess}. */
export type Converge = (request: ConvergeRequest) => Promise<ConvergeOutcome>;

const FINISHED: ReadonlySet<string> = new Set([
  'created',
  'updated',
  'adopted',
  'deleted',
  'orphaned',
  'replaced',
  'ran',
  'skipped',
]);

function phaseOf(status: string): ResourcePhase {
  if (status === 'pending') return 'pending';
  if (status === 'fail') return 'failed';
  return FINISHED.has(status) ? 'done' : 'running';
}

/** Alchemy's typed event as a converge event; undefined for the events Composer does not show. */
export function toConvergeEvent(event: Alchemist.Event): ConvergeEvent | undefined {
  switch (event.type) {
    case 'apply.resource.status':
      return {
        kind: 'resource',
        fqn: event.fqn,
        resourceType: event.resourceType,
        status: event.status,
        phase: phaseOf(event.status),
        ...(event.message === undefined ? {} : { message: event.message }),
      };
    case 'apply.resource.note':
      return {
        kind: 'log',
        severity: event.kind === undefined ? 'info' : 'verbose',
        text: `${event.fqn}: ${event.message}`,
      };
    default:
      return undefined;
  }
}

const SEVERITY_OF: Readonly<Record<string, 'info' | 'warn' | undefined>> = {
  info: 'info',
  warn: 'warn',
  error: 'warn',
  fatal: 'warn',
};

/** Alchemy's log lines at info and above, as Alchemy's console sink would print them. Typed events are left to `Alchemist.onEvent`. */
function logEvents(emit: (event: ConvergeEvent) => void) {
  return Logger.make<unknown, void>((options) => {
    const record = recordOf(options);
    const severity = SEVERITY_OF[record.level];
    if (severity === undefined) return;
    if (record.kind === 'log') {
      const fqn = record.attributes['fqn'];
      const prefix = typeof fqn === 'string' ? `${fqn}: ` : '';
      emit({ kind: 'log', severity, text: `${prefix}${record.data.message}` });
      if (record.data.cause !== null) emit({ kind: 'log', severity, text: record.data.cause });
    } else if (record.kind === 'output') {
      emit({ kind: 'log', severity: 'verbose', text: record.data.text });
    }
  });
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {
    // Not JSON-serializable, such as a cycle.
  }
  return String(value);
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null;
}

function stringField(error: Record<PropertyKey, unknown>, key: string): string | undefined {
  const value = error[key];
  return typeof value === 'string' ? value : undefined;
}

const KNOWN_KINDS: ReadonlySet<string> = new Set(NEXT_ACTION_KINDS);

function isNextActionKind(kind: unknown): kind is ConvergeNextAction['kind'] {
  return typeof kind === 'string' && KNOWN_KINDS.has(kind);
}

/** A next action copied as plain data. A bare string is prose advice, and so is an action of a kind this version does not know; an entry with no label is dropped. */
export function nextActionOf(action: unknown): ConvergeNextAction | undefined {
  if (typeof action === 'string') return { kind: 'user-choice', label: action };
  if (!isRecord(action)) return undefined;
  const label = stringField(action, 'label');
  if (label === undefined) return undefined;
  const kind = action['kind'];
  const command = stringField(action, 'command');
  const url = stringField(action, 'url');
  const reason = stringField(action, 'reason');
  const commands = action['commands'];
  return {
    kind: isNextActionKind(kind) ? kind : 'user-choice',
    label,
    ...(command === undefined ? {} : { command }),
    ...(Array.isArray(commands) && commands.every((entry) => typeof entry === 'string')
      ? { commands: [...commands] }
      : {}),
    ...(url === undefined ? {} : { url }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function nextActionsOf(error: Record<PropertyKey, unknown>): readonly ConvergeNextAction[] {
  const actions = error['nextActions'];
  if (!Array.isArray(actions)) return [];
  return actions.flatMap((action) => {
    const copied = nextActionOf(action);
    return copied === undefined ? [] : [copied];
  });
}

/** The fields a structured error carries beyond its tag and message. In the error protocol, `fix` is the prose fallback for next actions, so it is kept only when the error has none. */
function structuredFields(
  error: Record<PropertyKey, unknown> & { readonly code: string; readonly message: string },
): Omit<ConvergeFailureReason, 'tag' | 'message' | 'cause'> {
  const why = stringField(error, 'why');
  const fix = stringField(error, 'fix');
  const docsUrl = stringField(error, 'docsUrl');
  const nextActions = nextActionsOf(error);
  return {
    code: error.code,
    summary: error.message,
    ...(why === undefined ? {} : { why }),
    ...(fix === undefined || fix === why || nextActions.length > 0 ? {} : { fix }),
    ...(nextActions.length === 0 ? {} : { nextActions }),
    ...(docsUrl === undefined ? {} : { docsUrl }),
  };
}

/** The reason for the first structured error in the error's cause chain, past any unstructured wrappers: an unstructured cause's text is usually already in the message that wraps it. */
function structuredCause(
  error: Record<PropertyKey, unknown>,
  seen: ReadonlySet<unknown>,
): Pick<ConvergeFailureReason, 'cause'> {
  const visited = new Set(seen);
  for (let cause = error['cause']; isRecord(cause) && !visited.has(cause); cause = cause['cause']) {
    if (isStructuredError(cause)) return { cause: reasonOf(cause, new Set([...visited, cause])) };
    visited.add(cause);
  }
  return {};
}

function reasonOf(error: unknown, seen: ReadonlySet<unknown>): ConvergeFailureReason {
  if (!isRecord(error)) return { tag: 'Unknown', message: textOf(error) };
  const wrapped = wrappedProviderError(error);
  if (wrapped !== undefined) return reasonOf(wrapped, seen);
  if (isStructuredError(error)) {
    return {
      tag: error.code,
      message: error.message,
      ...structuredFields(error),
      ...structuredCause(error, seen),
    };
  }
  const message = typeof error['message'] === 'string' ? error['message'] : undefined;
  const tag =
    typeof error['_tag'] === 'string'
      ? error['_tag']
      : error instanceof Error
        ? error.name
        : 'Unknown';
  return { tag, message: message ?? textOf(error), ...structuredCause(error, seen) };
}

/**
 * One error as a reason. A wrapped provider failure reports the error it wraps. A structured
 * error (a dotted code and a message) reports its code as its tag, and its `why`, `fix`, next
 * actions and docs link. Any error caused by a structured error reports that error as its cause.
 */
export function failureReasonOf(error: unknown): ConvergeFailureReason {
  return reasonOf(error, new Set([error]));
}

/** The errors a converge failed with, one per distinct error, interruptions left out. */
export function failureReasons(cause: Cause.Cause<unknown>): readonly ConvergeFailureReason[] {
  const reasons = cause.reasons.flatMap((reason): ConvergeFailureReason[] => {
    if (Cause.isInterruptReason(reason)) return [];
    return [failureReasonOf(Cause.isFailReason(reason) ? reason.error : reason.defect)];
  });
  const unique = new Map(reasons.map((reason) => [`${reason.tag}\0${reason.message}`, reason]));
  return unique.size > 0
    ? [...unique.values()]
    : [{ tag: 'Unknown', message: Cause.pretty(cause) }];
}

/** A stream for Alchemy's terminal output that hands each write to `write`; it reports the terminal's size and colours as stderr does. */
function writingTo(write: (text: string) => void): NodeJS.WriteStream {
  const stream: NodeJS.WriteStream = Object.create(process.stderr);
  stream.write = (chunk: string | Uint8Array) => {
    try {
      write(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    } catch {
      // Rendering is the caller's; its failures are not the deploy's.
    }
    return true;
  };
  return stream;
}

function program(request: ConvergeRequest, emit: (event: ConvergeEvent) => void) {
  const terminal = request.output === undefined ? process.stderr : writingTo(request.output);
  return Effect.gen(function* () {
    const plan = yield* Alchemist.plan({
      stack: request.stack,
      operation: request.operation,
      stage: request.stage,
      updateStateStore: true,
    });
    yield* Alchemist.apply(plan);
  }).pipe(
    Alchemist.onEvent((event) =>
      Effect.sync(() => {
        const converted = toConvergeEvent(event);
        if (converted !== undefined) emit(converted);
      }),
    ),
    Effect.scoped,
    Effect.provide(Logger.layer([logEvents(emit)])),
    Effect.provide(Interaction.layerNonInteractive({ stdout: terminal, stderr: terminal })),
    Effect.provide(Alchemist.layer()),
  );
}

/**
 * Plans and applies `stack` in this process, as `alchemy deploy --yes` or `alchemy destroy --yes` would.
 * The plan's scope, and the state-store lease it holds when the store has one, closes before this
 * returns, including when `signal` interrupts it. One converge runs at a time
 * per process, across every install of this module: a second call while one
 * runs is refused.
 */
export const convergeInProcess: Converge = async (request) => {
  if (convergeRunning()) return { kind: 'refused', reason: 'already-running' };
  if (!isMainThread && process.cwd() !== request.cwd) {
    return { kind: 'refused', reason: 'worker-thread' };
  }
  const emit = (event: ConvergeEvent): void => {
    try {
      request.onEvent?.(event);
    } catch {
      // Rendering is the caller's; its failures are not the deploy's.
    }
  };
  try {
    const effect = program(request, emit);
    const held = await holdingConvergeProcess(request.env, request.cwd, async () => {
      const exit = await Effect.runPromiseExit(
        effect,
        request.signal === undefined ? undefined : { signal: request.signal },
      );
      if (Exit.isSuccess(exit)) return { kind: 'applied' } as const;
      if (Cause.hasInterruptsOnly(exit.cause)) return { kind: 'interrupted' } as const;
      return { kind: 'failed', reasons: failureReasons(exit.cause) } as const;
    });
    return held.held ? held.value : { kind: 'refused', reason: 'already-running' };
  } catch (error) {
    return { kind: 'failed', reasons: [failureReasonOf(error)] };
  }
};
