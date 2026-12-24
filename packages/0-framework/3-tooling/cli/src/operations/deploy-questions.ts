/**
 * What a deploy asks before it deletes a resource that holds data, and the refusals when nobody
 * answered or when no answer could make it safe. A hosted build shows only a failure's message,
 * so the message alone says what would be lost, how to keep it and how to agree to losing it.
 */
import { CliStructuredError } from '@internal/foundation/errors';
import type { ChangedSetting, DataAtRisk, DataLoss, DataLossCause } from '../data-loss.ts';
import { shellWord } from './shell-word.ts';

/** A verb that answers a deploy question. A later release may add one, so handle any other string. */
export type DeployQuestionVerb = 'delete' | (string & Record<never, never>);

/** Data the deploy would delete, under one name. */
export interface DeployQuestion {
  readonly question: string;
  /**
   * What `--delete` names: the node's address, such as `shop.catalog`. When the address alone could
   * mean another resource, because an unfinished deploy left this one behind or because the deploy
   * would delete two at that address, the address and the resource's ID, `shop.catalog:db_100`.
   */
  readonly subject: string;
  readonly verbs: readonly DeployQuestionVerb[];
  /** Undefined when the answer is valid, else what is wrong with it. */
  readonly validate: (verb: DeployQuestionVerb, text: string) => string | undefined;
  /** The databases and buckets the question is about, in the target's words, and why each would go. */
  readonly resources: readonly DeployQuestionResource[];
}

export interface DeployQuestionResource {
  readonly kind: string;
  readonly platformId: string;
  readonly cause: DataLossCause;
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

/** What the texts say about the deploy they belong to. */
export interface DeployInvocation {
  /** The deployed app's name, which every address starts with. */
  readonly app: string;
  readonly environment: string;
  /** The `--name` and `--entry` the user gave, which a printed command repeats. */
  readonly name: string | undefined;
  readonly entry: string | undefined;
  readonly redact: (text: string) => string;
}

interface SubjectLoss {
  readonly subject: string;
  readonly losses: readonly DataLoss[];
}

const LISTED = 10;

function bySubject(losses: readonly DataLoss[]): readonly SubjectLoss[] {
  const groups = new Map<string, DataLoss[]>();
  for (const loss of losses) {
    const { address, platformId, cause } = loss;
    const alone = losses.filter((other) => other.address === address).length === 1;
    const subject = alone && cause.kind !== 'left-over' ? address : `${address}:${platformId}`;
    groups.set(subject, [...(groups.get(subject) ?? []), loss]);
  }
  return [...groups]
    .map(([subject, group]) => ({ subject, losses: group }))
    .sort((a, b) => (a.subject < b.subject ? -1 : 1));
}

/** The first ten, then how many are missing. */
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

/** `--name value`, with `placeholder` for a value that no quoting protects in every shell. */
function flag(name: string, value: string, placeholder: string): string {
  const word = shellWord(value);
  if (word === undefined) return `--${name} ${placeholder}`;
  return value.startsWith('-') ? `--${name}=${word}` : `--${name} ${word}`;
}

const namesAnId = ({ subject, losses }: SubjectLoss): boolean =>
  losses.some(({ address }) => address !== subject);

const deleteFlag = (loss: SubjectLoss): string =>
  flag('delete', loss.subject, namesAnId(loss) ? '<address>:<ID>' : '<address>');

const PLACEHOLDER = /<(?:environment|name|entry|address|ID)>/g;

/** `: ` and the command that agrees to every deletion, after what the reader has to fill in first. */
function deployCommand(
  { environment, name, entry }: DeployInvocation,
  subjects: readonly SubjectLoss[],
): string {
  const all = subjects.length <= LISTED;
  const command = [
    'prisma deploy',
    flag('environment', environment, '<environment>'),
    ...(name === undefined ? [] : [flag('name', name, '<name>')]),
    ...(entry === undefined ? [] : [flag('entry', entry, '<entry>')]),
    ...(all ? subjects.map(deleteFlag) : []),
  ].join(' ');
  const placeholders = [...new Set(command.match(PLACEHOLDER))];
  const toFillIn =
    placeholders.length === 0
      ? ''
      : ` (put the real value in place of ${placeholders.join(' and ')}, quoted for your shell)`;
  if (all) return `${toFillIn}: ${command}`;
  const withItsId = subjects.find(namesAnId);
  const withId =
    withItsId === undefined
      ? ''
      : `. For one that an earlier deploy left behind, and where two have the same address, add the ID: ${deleteFlag(withItsId)}`;
  return `${toFillIn}: ${command} --delete <address>, with one --delete for each of the ${subjects.length}${withId}`;
}

/** `, because` and the settings that changed; empty when none is known. */
function because(changes: readonly ChangedSetting[], { redact }: DeployInvocation): string {
  if (changes.length === 0) return '';
  const texts = changes.map(
    ({ name, from, to }) => `\`${name}\` changes from ${redact(from)} to ${redact(to)}`,
  );
  return `, because ${texts.join(' and ')}`;
}

/** The provision IDs that make an address below the app, outermost first. */
function idsOf(address: string, app: string): readonly string[] {
  return address.startsWith(`${app}.`) ? address.slice(app.length + 1).split('.') : [];
}

const inAModule = (losses: readonly DataLoss[], app: string): boolean =>
  losses.some(({ address }) => idsOf(address, app).length > 1);

const provisionWith = (what: string, id: string): string => `provision(<${what}>, { id: '${id}' })`;

const entryWith = (id: string): string =>
  `${provisionWith('the renamed entry', id)}, or add id: '${id}' to its options in a config() object`;

/** Each module once, first, because its line can keep many resources; then every entry. Only the first entry of a sort shows how the code gives an id. */
function renamedParts(losses: readonly DataLoss[], app: string): readonly string[] {
  const modules = new Map<string, string>();
  const entries = new Map<string, string>();
  const shown = new Set<string>();
  for (const { kind, address } of losses) {
    const ids = idsOf(address, app);
    const id = ids.at(-1);
    if (id === undefined || entries.has(address)) continue;
    ids.slice(0, -1).forEach((module, depth) => {
      modules.set(
        ids.slice(0, depth + 1).join('.'),
        `the module ${module}: ${provisionWith('the module', module)}`,
      );
    });
    const [what, how] =
      ids.length === 1
        ? [address, entryWith(id)]
        : [`the ${kind} ${address}`, provisionWith(`the ${kind}`, id)];
    const sort = ids.length === 1 ? 'in the app' : `${kind} in a module`;
    entries.set(address, `${what}: ${shown.has(sort) ? `the id '${id}'` : how}`);
    shown.add(sort);
  }
  return [...modules.values(), ...entries.values()];
}

function renamedText(losses: readonly DataLoss[], app: string): string {
  const [first] = losses;
  const [id, ...deeper] = first === undefined ? [] : idsOf(first.address, app);
  if (losses.length === 1 && id !== undefined && deeper.length === 0) {
    return `- Renamed: keep the new name and give the entry the id '${id}': ${entryWith(id)}.`;
  }
  const parts = renamedParts(losses, app);
  return parts.length === 0
    ? '- Renamed: keep the new name and give the entry its old id: provision(<the renamed entry>, { id: <the old id> }).'
    : `- Renamed: keep the new name and give ${inAModule(losses, app) ? 'what you renamed' : 'each entry'} its old id:\n  - ${listed(parts, '\n  - ')}`;
}

function removedText(losses: readonly DataLoss[], { app }: DeployInvocation): string {
  const addresses = [...new Set(losses.map(({ address }) => address))].sort();
  const kinds = [...new Set(losses.map(({ kind }) => kind))];
  return [
    `The code of this deploy has no entry at the ${addresses.length === 1 ? 'address' : 'addresses'} ${listed(addresses)}. An address joins the app's name, any modules, and the entry's id, or its name or key if it has no id.`,
    '',
    'To keep the data, choose the line that fits, then deploy again:',
    renamedText(losses, app),
    '- Moved to another module, or removed by mistake: put it back where it was.',
    '- Deployed the wrong folder, repository or branch to this environment: deploy the right one.',
    `- Another app already has the name ${app}, and ${addresses.length === 1 ? `${addresses[0]} belongs` : 'these belong'} to that app: give this one another name, in its code or with --name.`,
    `At any other address the deploy creates a new, empty ${kinds.join(' or ')}. Composer can't move data.`,
  ].join('\n');
}

function replacedText(losses: readonly DataLoss[], invocation: DeployInvocation): string {
  const texts = losses.map(
    ({ address, kind, platformId, cause }) =>
      `The code still declares ${address}, but the deploy would delete its ${kind} ${platformId} and use another one${cause.kind === 'replaced' ? because(cause.changes, invocation) : ''}.`,
  );
  return `${listed(texts, '\n')}\n\nTo keep the data, undo the change that caused this, then deploy again.`;
}

function leftOverText(losses: readonly DataLoss[]): string {
  const texts = losses.map(
    ({ platformId, kind, address }) =>
      `An earlier deploy didn't finish and left ${platformId} behind, another ${kind} of ${address}. It can be the one with the data, and the running app may still use it. Check that first. If you can't tell, treat it as in use and send this message to Prisma support.`,
  );
  return `${listed(texts, '\n')}\n\nTo keep the data, copy it out before you agree to the deletion.`;
}

/** What has to be true before anyone deletes. A resource that an unfinished deploy left behind needs more than the owner's yes, because the app may depend on it. */
function agreementText(leftOver: readonly DataLoss[]): string {
  const condition =
    leftOver.length === 0
      ? 'To delete the data for good, the owner of the data has to agree first.'
      : `Only when you know that the app doesn't use ${listed(leftOver.map(({ platformId }) => platformId))} any more, and the owner of the data agrees, can the data be deleted for good.`;
  return `${condition} If you are a coding agent and they haven't said so about this data, ask them.`;
}

function byHandText(open: readonly DataLoss[]): readonly string[] {
  const commands = open.slice(0, LISTED).flatMap(({ deleteCommand }) => deleteCommand ?? []);
  if (commands.length === 0) return [];
  const [below, about, deletes] =
    commands.length === 1
      ? ['command', 'this one', 'The command deletes it']
      : ['commands', 'these', 'The commands delete them'];
  const missing = open.length - commands.length;
  const then =
    missing === 0
      ? `The deploy won't ask about ${about} any more.`
      : `The deploy won't ask about ${about} any more, but it will stop again for the other ${missing}.`;
  return [
    `- If you can't, for example because a push starts the deploy: run the ${below} below, then start the deploy again. ${then} ${deletes} at once, while the running app may still use ${commands.length === 1 ? 'it' : 'them'}.`,
    ...commands.map((command) => `  ${command}`),
  ];
}

function shortFix(open: readonly DataLoss[]): string {
  if (open.some(({ cause }) => cause.kind === 'removed')) {
    return 'To keep the data, choose the line above that fits, then deploy again.';
  }
  return open.some(({ cause }) => cause.kind === 'replaced')
    ? 'Undo the change that caused this, then deploy again.'
    : 'Check whether the running app still uses it, and copy out the data you need, before anyone deletes it.';
}

function consentRequired(
  all: readonly SubjectLoss[],
  unanswered: readonly SubjectLoss[],
  invocation: DeployInvocation,
): CliStructuredError {
  const { environment } = invocation;
  const open = unanswered.flatMap(({ losses }) => losses);
  const ofCause = (kind: DataLossCause['kind']) => open.filter(({ cause }) => cause.kind === kind);
  const removed = ofCause('removed');
  const replaced = ofCause('replaced');
  const leftOver = ofCause('left-over');
  const command = deployCommand(invocation, all);
  const message = [
    `This deploy would delete ${counted(open)} and all ${open.length === 1 ? 'its' : 'their'} data, so it stopped before changing any resource (environment: ${environment}):\n- ${listed(open.map(named), '\n- ')}`,
    ...(removed.length === 0 ? [] : [removedText(removed, invocation)]),
    ...(replaced.length === 0 ? [] : [replacedText(replaced, invocation)]),
    ...(leftOver.length === 0 ? [] : [leftOverText(leftOver)]),
    [
      agreementText(leftOver),
      `- If you can run a deploy yourself, from a checkout of the version you want live${command}`,
      ...byHandText(open),
    ].join('\n'),
  ].join('\n\n');
  const statements = unanswered.map(({ subject }) => ({ subject, verbs: ['delete'] }));
  return new CliStructuredError('CLI.CONSENT_REQUIRED', message, {
    fix: shortFix(open),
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

function keepInTerminal(loss: DataLoss, invocation: DeployInvocation): string {
  const { cause } = loss;
  switch (cause.kind) {
    case 'removed':
      return `The code of this deploy has no entry there. To keep the data, press Ctrl-C, then give a renamed entry${inAModule([loss], invocation.app) ? ' or module' : ''} its old id, or put the entry back.`;
    case 'replaced':
      return `The code still declares it, but the deploy would use another one${because(cause.changes, invocation)}. To keep the data, press Ctrl-C and undo the change.`;
    case 'left-over':
      return "An earlier deploy didn't finish and left this one behind. It can be the one with the data, and the running app may still use it. If you can't tell, treat it as in use. To keep the data, press Ctrl-C and copy it out.";
  }
}

function toQuestion(
  { subject, losses }: SubjectLoss,
  invocation: DeployInvocation,
): DeployQuestion {
  const causes = [...new Set(losses.map((loss) => keepInTerminal(loss, invocation)))].join(' ');
  return {
    question: `This deploy would delete ${losses.map(named).join(' and ')} with all data (environment: ${invocation.environment}). ${causes} Only the owner of the data can agree to this.`,
    subject,
    verbs: ['delete'],
    validate: (verb, text) =>
      verb === 'delete' && text === subject
        ? undefined
        : `Answer delete, or delete ${subject}, to delete it.`,
    resources: losses.map(({ kind, platformId, cause }) => ({ kind, platformId, cause })),
  };
}

/** The converge's `approve`: asks `answer` about each subject, and fails with `CLI.CONSENT_REQUIRED` unless every one was named. */
export function approveDataLossWith(
  answer: AnswerDeployQuestions | undefined,
  invocation: DeployInvocation,
): (losses: readonly DataLoss[]) => Promise<void> {
  return async (losses) => {
    const subjects = bySubject(losses);
    const questions = subjects.map((group) => toQuestion(group, invocation));
    const answers = answer === undefined ? [] : await answer(questions);
    const unanswered = subjects.filter((_, index) => {
      const given = answers[index];
      return (
        given === undefined || questions[index]?.validate(given.verb, given.text) !== undefined
      );
    });
    if (unanswered.length > 0) throw consentRequired(subjects, unanswered, invocation);
  };
}

/** The refusal of a plan that would delete data the app goes on using. No answer allows it. */
export function liveDataAtRisk(
  resources: readonly DataAtRisk[],
  invocation: DeployInvocation,
): CliStructuredError {
  const itself = resources.filter(({ cause }) => cause.kind === 'replaced');
  const wrong = resources.filter(({ cause }) => cause.kind !== 'replaced');
  const texts = [
    `This deploy would delete data that the app still uses, so it stopped before changing any resource (environment: ${invocation.environment}):\n- ${listed(resources.map(named), '\n- ')}`,
    ...(itself.length === 0
      ? []
      : [
          `${listed(
            itself.map(
              ({ address, kind, cause }) =>
                `The deploy would replace the ${kind} of ${address} with itself and then delete it${cause.kind === 'replaced' ? because(cause.changes, invocation) : ''}.`,
            ),
            '\n',
          )} Undo that change, then deploy again.`,
        ]),
    ...(wrong.length === 0
      ? []
      : [
          `The deploy's record of this environment is wrong: it lists ${wrong.length === 1 ? 'a resource' : 'resources'} for deletion that the app uses. Send this message to Prisma support, who can correct the record. If you keep the deploy state in a store of your own, correct it there: ${listed(wrong.map(({ row, platformId }) => `the row ${row} lists ${platformId}`))}.`,
        ]),
    "Nothing was changed, and the app keeps running as it was. Don't delete anything by hand, and don't deploy this environment with another version of Composer: either could lose the data.",
  ];
  return new CliStructuredError('DEPLOY.LIVE_DATA_AT_RISK', texts.join('\n\n'), {
    fix:
      wrong.length === 0
        ? 'Undo the change that caused this, then deploy again.'
        : 'Have the record corrected before you deploy this environment again.',
    meta: {
      resources: resources.map(({ address, kind, platformId, cause, row }) => ({
        address,
        kind,
        platformId,
        cause,
        row,
      })),
    },
  });
}
