/**
 * A converge failure's reasons as text, in the CLI engine's diagnostic layout: `[CODE] summary`,
 * an indented `why:`, one `→` line per fix and next action, and a `docs:` link. A reason's cause
 * is printed under it, indented.
 */
import type { ConvergeFailureReason } from './converge-in-process.ts';
import { type ConvergeNextAction, nextActionOf } from './next-action.ts';

const INDENT = '  ';
const WHY_CONTINUATION = '       ';
const CUT = '…';

function headline({ tag, message, code, summary }: ConvergeFailureReason): string {
  if (code !== undefined) return `[${code}] ${summary ?? message}`;
  return tag === 'Error' || tag === 'Unknown' || message.startsWith(tag)
    ? message
    : `${tag}: ${message}`;
}

/** A next action as the engine's layout prints it after its arrow: the label, then the command or URL when that says more. */
function nextActionText({ label, command, url }: ConvergeNextAction): string {
  const target = command ?? url;
  return target === undefined || target === label ? label : `${label}: ${target}`;
}

function reasonLines(reason: ConvergeFailureReason): readonly string[] {
  const lines = [headline(reason)];
  if (reason.why !== undefined) {
    const [first, ...rest] = reason.why.split('\n');
    lines.push(`${INDENT}why: ${first}`, ...rest.map((line) => `${WHY_CONTINUATION}${line}`));
  }
  if (reason.fix !== undefined) lines.push(`→ ${reason.fix}`);
  for (const action of reason.nextActions ?? []) lines.push(`→ ${nextActionText(action)}`);
  if (reason.docsUrl !== undefined) lines.push(`${INDENT}docs: ${reason.docsUrl}`);
  if (reason.cause !== undefined) {
    lines.push(...reasonLines(reason.cause).map((line) => `${INDENT}${line}`));
  }
  return lines;
}

/** The reasons as text, one after another. */
export function failureReasonsText(reasons: readonly ConvergeFailureReason[]): string {
  return reasons.flatMap(reasonLines).join('\n');
}

/** `action` with `edit` applied to every string it carries. */
export function mapNextActionText(
  action: ConvergeNextAction,
  edit: (text: string) => string,
): ConvergeNextAction {
  return {
    kind: action.kind,
    label: edit(action.label),
    ...(action.command === undefined ? {} : { command: edit(action.command) }),
    ...(action.commands === undefined ? {} : { commands: action.commands.map(edit) }),
    ...(action.url === undefined ? {} : { url: edit(action.url) }),
    ...(action.reason === undefined ? {} : { reason: edit(action.reason) }),
  };
}

/** `reason` with `edit` applied to every string it carries, its cause's included. */
export function mapFailureReasonText(
  reason: ConvergeFailureReason,
  edit: (text: string) => string,
): ConvergeFailureReason {
  return {
    tag: edit(reason.tag),
    message: edit(reason.message),
    ...(reason.code === undefined ? {} : { code: edit(reason.code) }),
    ...(reason.summary === undefined ? {} : { summary: edit(reason.summary) }),
    ...(reason.why === undefined ? {} : { why: edit(reason.why) }),
    ...(reason.fix === undefined ? {} : { fix: edit(reason.fix) }),
    ...(reason.nextActions === undefined
      ? {}
      : { nextActions: reason.nextActions.map((action) => mapNextActionText(action, edit)) }),
    ...(reason.docsUrl === undefined ? {} : { docsUrl: edit(reason.docsUrl) }),
    ...(reason.cause === undefined ? {} : { cause: mapFailureReasonText(reason.cause, edit) }),
  };
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * `value` read back as a reason, or `undefined` when it has no string tag and message. It reads
 * leniently, as the side that wrote it may be a newer version: a next action of an unknown kind
 * is prose advice, a malformed field or next action is left out, and so is a malformed cause.
 */
export function readFailureReason(value: unknown): ConvergeFailureReason | undefined {
  if (!isRecord(value)) return undefined;
  const { tag, message } = value;
  if (typeof tag !== 'string' || typeof message !== 'string') return undefined;
  const fields = Object.fromEntries(
    ['code', 'summary', 'why', 'fix', 'docsUrl'].flatMap((key) => {
      const field = optionalString(value[key]);
      return field === undefined ? [] : [[key, field]];
    }),
  );
  const actions = Array.isArray(value['nextActions'])
    ? value['nextActions'].flatMap((action) => {
        const read = nextActionOf(action);
        return read === undefined ? [] : [read];
      })
    : [];
  const cause = readFailureReason(value['cause']);
  return {
    tag,
    message,
    ...fields,
    ...(actions.length === 0 ? {} : { nextActions: actions }),
    ...(cause === undefined ? {} : { cause }),
  };
}

/** The reasons a failure's `meta` carries; empty when it carries none. */
export function failureReasonsIn(
  meta: Readonly<Record<string, unknown>> | undefined,
): readonly ConvergeFailureReason[] {
  const reasons = meta?.['reasons'];
  if (!Array.isArray(reasons)) return [];
  return reasons.flatMap((reason) => {
    const read = readFailureReason(reason);
    return read === undefined ? [] : [read];
  });
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}${CUT}`;
}

function cutFromMiddle(text: string, length: number): string {
  if (length <= 0) return CUT;
  const head = Math.ceil(length / 2);
  return `${text.slice(0, head)}${CUT}${text.slice(text.length - (length - head))}`;
}

interface WhyAt {
  /** The reason it belongs to, and how many causes down from it. */
  readonly index: number;
  readonly depth: number;
  readonly why: string;
}

function longestWhy(reasons: readonly ConvergeFailureReason[]): WhyAt | undefined {
  let longest: WhyAt | undefined;
  reasons.forEach((reason, index) => {
    for (
      let current: ConvergeFailureReason | undefined = reason, depth = 0;
      current !== undefined;
      current = current.cause, depth++
    ) {
      const why = current.why;
      if (why !== undefined && why.length > CUT.length && why.length > (longest?.why.length ?? 0)) {
        longest = { index, depth, why };
      }
    }
  });
  return longest;
}

function withWhy(reason: ConvergeFailureReason, depth: number, why: string): ConvergeFailureReason {
  if (depth === 0) return { ...reason, why };
  if (reason.cause === undefined) return reason;
  return { ...reason, cause: withWhy(reason.cause, depth - 1, why) };
}

/**
 * The reasons as text of at most `limit` characters. The longest `why` is cut from its middle
 * first, as often as needed, so the next actions and docs links at the end survive. Only when
 * no `why` is left to cut is the text cut at its end.
 */
export function failureReasonsTextWithin(
  reasons: readonly ConvergeFailureReason[],
  limit: number,
): string {
  let current = reasons;
  let text = failureReasonsText(current);
  while (text.length > limit) {
    const longest = longestWhy(current);
    if (longest === undefined) return truncate(text, limit);
    const { index, depth } = longest;
    const why = cutFromMiddle(longest.why, longest.why.length - (text.length - limit) - CUT.length);
    current = current.map((reason, at) => (at === index ? withWhy(reason, depth, why) : reason));
    text = failureReasonsText(current);
  }
  return text;
}

/**
 * A failure message of at most `limit` characters. When the message ends with its reasons'
 * text, the reasons are shortened by {@link failureReasonsTextWithin} and the head kept;
 * otherwise the message is cut at its end.
 */
export function failureMessageWithin(
  message: string,
  reasons: readonly ConvergeFailureReason[],
  limit: number,
): string {
  const text = failureReasonsText(reasons);
  if (reasons.length === 0 || !message.endsWith(`\n${text}`)) return truncate(message, limit);
  const head = message.slice(0, message.length - text.length);
  return truncate(`${head}${failureReasonsTextWithin(reasons, limit - head.length)}`, limit);
}
