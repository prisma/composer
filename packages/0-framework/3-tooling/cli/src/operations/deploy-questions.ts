/**
 * What a deploy asks before it deletes a resource that holds data, and the refusals when nobody
 * answered or when no answer could make it safe. A hosted build shows only a failure's message,
 * so the message alone says what would be lost, how to keep it and how to agree to losing it.
 */
import { CliStructuredError } from '@internal/foundation/errors';
import type { DataLoss, ProtectedData } from '../data-loss.ts';

/** A verb that answers a deploy question. A later release may add one, so handle any other string. */
export type DeployQuestionVerb = 'delete' | (string & Record<never, never>);

/** One address whose data the deploy would delete. */
export interface DeployQuestion {
  readonly question: string;
  /** The node's address, which `--delete` names. */
  readonly subject: string;
  readonly verbs: readonly DeployQuestionVerb[];
  /** How a verb's value is written, for a verb that takes more than the subject. */
  readonly forms: Readonly<Record<string, string>>;
  /** Undefined when the answer is valid, else what is wrong with it. */
  readonly validate: (verb: DeployQuestionVerb, text: string) => string | undefined;
  /** The databases and buckets the question is about, in the target's words. */
  readonly resources: readonly { readonly kind: string; readonly platformId: string }[];
}

export interface DeployAnswer {
  readonly verb: DeployQuestionVerb;
  /** What the verb applies to: the subject, for `delete`. */
  readonly text: string;
}

/**
 * Answers every question at once, one answer per question in question order. It is called once per
 * deploy, before anything is applied, with an empty list when nothing would be lost. Leave an
 * answer `undefined` to refuse: the deploy then fails with `CLI.CONSENT_REQUIRED`, naming what is
 * unanswered. An error it throws stops the deploy.
 */
export type AnswerDeployQuestions = (
  questions: readonly DeployQuestion[],
) => Promise<readonly (DeployAnswer | undefined)[]>;

/** The parts of the command line a printed command repeats. */
export interface DeployInvocation {
  readonly environment: string;
  readonly name: string | undefined;
  readonly entry: string | undefined;
}

interface AddressLoss {
  readonly address: string;
  readonly losses: readonly DataLoss[];
}

const LISTED = 10;

function byAddress(losses: readonly DataLoss[]): readonly AddressLoss[] {
  const groups = new Map<string, DataLoss[]>();
  for (const loss of losses) {
    const group = groups.get(loss.address);
    if (group === undefined) groups.set(loss.address, [loss]);
    else group.push(loss);
  }
  return [...groups]
    .map(([address, group]) => ({ address, losses: group }))
    .sort((a, b) => (a.address < b.address ? -1 : 1));
}

function listed(items: readonly string[], separator = ', '): string {
  const shown = items.slice(0, LISTED).join(separator);
  const more = items.length - LISTED;
  return more > 0 ? `${shown}${separator}and ${more} more` : shown;
}

function named({ kind, address, platformId }: DataLoss): string {
  return `${kind} ${address} (${platformId})`;
}

/** `a database`, `2 databases`, `a database and 2 buckets`. */
function counted(losses: readonly DataLoss[]): string {
  const counts = new Map<string, number>();
  for (const { kind } of losses) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts]
    .map(([kind, count]) => (count === 1 ? `a ${kind}` : `${count} ${kind}s`))
    .join(' and ');
}

function shellWord(text: string): string {
  return /^[\w.:@%+/,-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function flag(name: string, value: string): string {
  const word = shellWord(value);
  return value.startsWith('-') ? `--${name}=${word}` : `--${name} ${word}`;
}

function deployCommand(
  { environment, name, entry }: DeployInvocation,
  addresses: readonly string[],
): string {
  const command = [
    'prisma deploy',
    flag('environment', environment),
    ...(name === undefined ? [] : [flag('name', name)]),
    ...(entry === undefined ? [] : [flag('entry', entry)]),
  ];
  return addresses.length > LISTED
    ? `${command.join(' ')} --delete <address>, with one --delete for each of the ${addresses.length} addresses`
    : [...command, ...addresses.map((address) => flag('delete', address))].join(' ');
}

function because({ cause }: DataLoss): string {
  if (cause.kind !== 'replaced' || cause.changes.length === 0) return '';
  const changes = cause.changes.map(
    ({ name, from, to }) => `\`${name}\` changes from ${from} to ${to}`,
  );
  return `, because ${changes.join(' and ')}`;
}

/** One example per kind, because every address of one kind is kept the same way. */
function renamedAdvice(losses: readonly DataLoss[]): string {
  const examples = new Map<string, DataLoss>();
  for (const loss of losses) {
    if (loss.keepAddress !== undefined && !examples.has(loss.kind)) examples.set(loss.kind, loss);
  }
  if (examples.size === 0) return 'In code: provision(<the renamed entry>, { id: <the old id> }).';
  const one = new Set(losses.map(({ address }) => address)).size === 1;
  return [...examples.values()]
    .map(({ address, keepAddress }) => (one ? keepAddress : `For ${address}: ${keepAddress}`))
    .join(' ');
}

function removedText(losses: readonly DataLoss[]): string {
  const addresses = [...new Set(losses.map(({ address }) => address))].sort();
  const kinds = [...new Set(losses.map(({ kind }) => kind))];
  const empty = kinds.length === 1 ? `with an empty ${kinds[0]}` : 'empty';
  return [
    `The code of this deploy has nothing at the ${addresses.length === 1 ? 'address' : 'addresses'} ${listed(addresses)}. An address is the app's name, the modules around the entry, and the entry's id, which is its name or key unless the code sets one.`,
    '',
    'To keep the data, choose the line that fits, then deploy again:',
    `- Renamed: keep the new name and set the old id. ${renamedAdvice(losses)}`,
    '- Moved to another module, or removed by mistake: put it back where it was.',
    '- Deployed from another folder, repository or branch than the live app: deploy the right one.',
    `Any other address starts ${empty}, because Composer can't move data.`,
  ].join('\n');
}

function replacedText(losses: readonly DataLoss[]): string {
  return [
    ...losses
      .slice(0, LISTED)
      .map(
        (loss) =>
          `The code still declares ${loss.address}, but the deploy would delete its ${loss.kind} ${loss.platformId} and use another one${because(loss)}.`,
      ),
    '',
    'To keep the data, undo the change that caused this, then deploy again.',
  ].join('\n');
}

function leftOverText(losses: readonly DataLoss[]): string {
  return [
    ...losses
      .slice(0, LISTED)
      .map(
        ({ platformId, kind, address }) =>
          `${platformId} is an earlier ${kind} of ${address}, left over from a replacement that did not finish. The deploy would clean it up.`,
      ),
    '',
    'To keep that data, copy it out before you agree to the deletion.',
  ].join('\n');
}

function consentText(
  open: readonly DataLoss[],
  invocation: DeployInvocation,
  addresses: readonly string[],
): string {
  const commands = open.slice(0, LISTED).flatMap(({ deleteCommand }) => deleteCommand ?? []);
  const one = commands.length === 1;
  const inUse = open.some(({ cause }) => cause.kind !== 'left-over')
    ? `, while the live app may still use ${one ? 'it' : 'them'}`
    : '';
  const what = one ? `the ${open[0]?.kind}` : 'them';
  return [
    "To delete the data for good, the owner of the data has to agree first. If you are a coding agent and they haven't said so about this data, ask them.",
    `- With the app's code at hand: ${deployCommand(invocation, addresses)}`,
    ...(commands.length === 0
      ? []
      : [
          `- Without it, for example when a push starts the deploy: the next ${one ? 'command deletes' : 'commands delete'} ${what} at once${inUse}. Then start the deploy again.`,
          ...commands.map((command) => `  ${command}`),
        ]),
  ].join('\n');
}

function consentRequired(
  groups: readonly AddressLoss[],
  unanswered: readonly AddressLoss[],
  invocation: DeployInvocation,
): CliStructuredError {
  const open = unanswered.flatMap(({ losses }) => losses);
  const ofCause = (kind: DataLoss['cause']['kind']): readonly DataLoss[] =>
    open.filter(({ cause }) => cause.kind === kind);
  const removed = ofCause('removed');
  const replaced = ofCause('replaced');
  const leftOver = ofCause('left-over');
  const message = [
    [
      `This deploy would delete ${counted(open)} and all ${open.length === 1 ? 'its' : 'their'} data, so it stopped before changing any resource (environment: ${invocation.environment}):`,
      `- ${listed(open.map(named), '\n- ')}`,
    ].join('\n'),
    ...(removed.length === 0 ? [] : [removedText(removed)]),
    ...(replaced.length === 0 ? [] : [replacedText(replaced)]),
    ...(leftOver.length === 0 ? [] : [leftOverText(leftOver)]),
    consentText(
      open,
      invocation,
      groups.map(({ address }) => address),
    ),
  ].join('\n\n');
  const statements = unanswered.map(({ address }) => ({ subject: address, verbs: ['delete'] }));
  return new CliStructuredError('CLI.CONSENT_REQUIRED', message, {
    fix:
      removed.length > 0
        ? 'Set the old id on a renamed entry, or put the entry back, and deploy again. The message says how.'
        : 'Keep the data as described above, or name it with --delete once its owner has agreed.',
    meta: {
      ...(statements.length === 1 ? statements[0] : {}),
      unanswered: statements,
      resources: open.map(({ address, kind, platformId, cause }) => ({
        address,
        kind,
        platformId,
        cause,
      })),
    },
  });
}

const KEEP_IN_TERMINAL = {
  removed:
    'The code has nothing at that address. To keep the data, press Ctrl-C, then set the old id on a renamed entry, or put the entry back.',
  replaced: 'To keep the data, press Ctrl-C and undo the change.',
  'left-over': 'It is left over from a replacement that did not finish.',
} as const;

function toQuestion({ address, losses }: AddressLoss): DeployQuestion {
  const causes = [...new Set(losses.map((loss) => `${KEEP_IN_TERMINAL[loss.cause.kind]}`))].join(
    ' ',
  );
  return {
    question: `This deploy would delete ${losses.map((loss) => `${named(loss)}${because(loss)}`).join(' and ')} with all data. ${causes}`,
    subject: address,
    verbs: ['delete'],
    forms: {},
    validate: (verb, text) =>
      verb === 'delete' && text === address
        ? undefined
        : `Answer delete, or delete ${address}, to delete it.`,
    resources: losses.map(({ kind, platformId }) => ({ kind, platformId })),
  };
}

/** The converge's `approve`: asks `answer` about each address, and fails with `CLI.CONSENT_REQUIRED` unless every one was named. */
export function approveDataLossWith(
  answer: AnswerDeployQuestions | undefined,
  invocation: DeployInvocation,
): (losses: readonly DataLoss[]) => Promise<void> {
  return async (losses) => {
    const groups = byAddress(losses);
    const questions = groups.map(toQuestion);
    const answers = answer === undefined ? [] : await answer(questions);
    const unanswered = groups.filter((_, index) => {
      const given = answers[index];
      return (
        given === undefined || questions[index]?.validate(given.verb, given.text) !== undefined
      );
    });
    if (unanswered.length > 0) throw consentRequired(groups, unanswered, invocation);
  };
}

/** The refusal of a plan that would delete data no answer may delete. */
export function liveDataAtRisk(
  resources: readonly ProtectedData[],
  environment: string,
): CliStructuredError {
  const inUse = resources.filter(({ protection }) => protection === 'in-use');
  const why =
    inUse.length > 0
      ? `The app uses ${inUse.length === 1 ? 'it' : 'them'}, but the deploy's record of this environment also lists ${inUse.length === 1 ? 'it' : 'them'} as something to clean up. That record is wrong.`
      : 'A deploy never deletes this, because everything inside it would go too.';
  return new CliStructuredError(
    'DEPLOY.LIVE_DATA_AT_RISK',
    [
      `This deploy would delete ${inUse.length > 0 ? 'data that the app still uses' : 'what holds the whole app'}, so it stopped before changing any resource (environment: ${environment}):`,
      `- ${listed(resources.map(named), '\n- ')}`,
      '',
      `${why} Nothing was changed, and the app keeps running as it was.`,
      '',
      "Don't delete anything by hand, and don't deploy this environment with another version of Composer: either could lose the data. Send this message to Prisma support, who can correct the record.",
    ].join('\n'),
    {
      fix: 'Send this message to Prisma support before you deploy this environment again.',
      meta: {
        resources: resources.map(({ address, kind, platformId, protection }) => ({
          address,
          kind,
          platformId,
          protection,
        })),
      },
    },
  );
}
