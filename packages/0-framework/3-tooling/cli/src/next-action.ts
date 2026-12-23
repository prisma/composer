/**
 * A next action as plain data, shared by the converge that writes a failure's reasons and the
 * host that reads them back. Imports nothing, so the CLI's static graph stays free of the engine.
 */

/** The kinds of next action the CLI engine's protocol knows. */
export const NEXT_ACTION_KINDS = [
  'run-command',
  'open-url',
  'user-choice',
  'edit-file',
  'done',
] as const;

/**
 * A next action as data, in the shape of the CLI engine's `NextAction` (`@prisma/cli-engine/protocol`).
 * Declared here so the published types name no engine package; `converge-contract.test-d.ts`
 * keeps it identical to the engine's.
 */
export interface ConvergeNextAction {
  readonly kind: (typeof NEXT_ACTION_KINDS)[number];
  readonly label: string;
  readonly command?: string;
  readonly commands?: readonly string[];
  /** The address an `open-url` action sends the user to. */
  readonly url?: string;
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null;
}

function stringField(record: Record<PropertyKey, unknown>, key: string): string | undefined {
  const value = record[key];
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

/** The next actions `error` carries, copied as plain data; empty when it carries none. */
export function nextActionsOf(error: unknown): readonly ConvergeNextAction[] {
  const actions = isRecord(error) ? error['nextActions'] : undefined;
  if (!Array.isArray(actions)) return [];
  return actions.flatMap((action) => {
    const copied = nextActionOf(action);
    return copied === undefined ? [] : [copied];
  });
}

/** `error`, carrying `nextActions` when there are any. */
export function withNextActions<E extends Error>(
  error: E,
  nextActions: readonly ConvergeNextAction[],
): E {
  return nextActions.length === 0 ? error : Object.assign(error, { nextActions });
}
