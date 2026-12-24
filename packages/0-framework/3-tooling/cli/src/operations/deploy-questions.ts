/**
 * What a deploy asks before it deletes a resource that holds data, and the refusals when nobody
 * answered or when no answer could make it safe. A hosted build shows only a failure's message,
 * so the message alone says what would be lost, how to keep it and how to agree to losing it.
 */
import { CliStructuredError } from '@internal/foundation/errors';
import type { ChangedSetting, DataLoss, ProtectedData } from '../data-loss.ts';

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
  /** The deployed app name, which every address starts with. Not printed as a flag. */
  readonly app: string;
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

function changesText(changes: readonly ChangedSetting[]): string {
  return changes
    .map(({ name, from, to }) => `\`${name}\` changes from ${from} to ${to}`)
    .join(' and ');
}

/** The address the code would need, which differs from `address` for a row an earlier release named. */
function addressInCode({ address, ids }: DataLoss, app: string): string {
  return ids === undefined ? address : [app, ...ids].join('.');
}

function provisionWith(what: string, id: string): string {
  return `provision(<${what}>, { id: '${id}' })`;
}

function renamedEntry(id: string, idExample: string | undefined): string {
  const inCode = `With provision(): ${provisionWith('the renamed entry', id)}.`;
  return idExample === undefined ? inCode : `${inCode} ${idExample}`;
}

/** Each module once, first, because its line can keep many resources; then every entry. Only the first of a kind shows how the code gives an id. */
function renamedParts(losses: readonly DataLoss[], app: string): readonly string[] {
  const modules = new Map<string, string>();
  const entries = new Map<string, string>();
  const shown = new Set<string>();
  for (const loss of losses) {
    const { ids, kind, idExample } = loss;
    const id = ids?.at(-1);
    const address = addressInCode(loss, app);
    if (ids === undefined || id === undefined || entries.has(address)) continue;
    ids.slice(0, -1).forEach((module, depth) => {
      modules.set(
        ids.slice(0, depth + 1).join('.'),
        `the module ${module}: ${provisionWith('the module', module)}`,
      );
    });
    const example = `${kind} ${ids.length === 1 ? 'in the app' : 'in a module'}`;
    const how = shown.has(example)
      ? `the id '${id}'`
      : ids.length === 1
        ? renamedEntry(id, idExample)
        : provisionWith(`the ${kind}`, id);
    shown.add(example);
    entries.set(
      address,
      ids.length === 1 ? `${address}: ${how}` : `the ${kind} ${address}: ${how}`,
    );
  }
  return [...modules.values(), ...entries.values()];
}

function renamedText(losses: readonly DataLoss[], app: string): string {
  const [first] = losses;
  const id = first?.ids?.length === 1 ? first.ids[0] : undefined;
  if (losses.length === 1 && first !== undefined && id !== undefined) {
    return `- Renamed: keep the new name and give the entry the id '${id}'. ${renamedEntry(id, first.idExample)}`;
  }
  const parts = renamedParts(losses, app);
  if (parts.length === 0) {
    return '- Renamed: keep the new name and give the entry its old id: provision(<the renamed entry>, { id: <the old id> }).';
  }
  const inModules = losses.some(({ ids }) => ids !== undefined && ids.length > 1);
  return `- Renamed: keep the new name and give ${inModules ? 'what you renamed' : 'each entry'} its old id:\n  - ${listed(parts, '\n  - ')}`;
}

function removedText(losses: readonly DataLoss[], app: string): string {
  const addresses = [...new Set(losses.map((loss) => addressInCode(loss, app)))].sort();
  const kinds = [...new Set(losses.map(({ kind }) => kind))];
  const recorded = losses.filter((loss) => addressInCode(loss, app) !== loss.address);
  return [
    `The code of this deploy has no entry at the ${addresses.length === 1 ? 'address' : 'addresses'} ${listed(addresses)}. An address joins the app's name, any modules, and the entry's id, or its name or key if it has no id.`,
    ...recorded
      .slice(0, LISTED)
      .map(
        (loss) =>
          `${loss.address} is the name an earlier Composer gave the ${loss.kind} of ${addressInCode(loss, app)}. Only --delete takes it.`,
      ),
    '',
    'To keep the data, choose the line that fits, then deploy again:',
    renamedText(losses, app),
    '- Moved to another module, or removed by mistake: put it back where it was.',
    '- Deployed the wrong folder, repository or branch to this environment: deploy the right one.',
    `- Another app already has the name ${app}: deploy this one under another name, with --name.`,
    `At any other address the deploy creates a new, empty ${kinds.join(' or ')}. Composer can't move data.`,
  ].join('\n');
}

function replacedText(losses: readonly DataLoss[]): string {
  return [
    ...losses
      .slice(0, LISTED)
      .map(
        (loss) =>
          `The code still declares ${loss.address}, but the deploy would delete its ${loss.kind} ${loss.platformId} and use another one${loss.cause.kind === 'replaced' && loss.cause.changes.length > 0 ? `, because ${changesText(loss.cause.changes)}` : ''}.`,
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
          `A replacement of ${address} started and didn't finish. ${platformId} is the old ${kind}, and the running app may still use it. Check that first. If you can't tell, treat it as in use and send this message to Prisma support.`,
      ),
    '',
    'To keep the data, copy it out before you agree to the deletion.',
  ].join('\n');
}

/** What has to be true before anyone deletes. An old resource of an unfinished replacement needs more than the owner's yes, because the app may depend on it. */
function agreement(open: readonly DataLoss[]): string {
  const old = open.filter(({ cause }) => cause.kind === 'left-over');
  const condition =
    old.length === 0
      ? 'To delete the data for good, the owner of the data has to agree first.'
      : `Only when you know that the app doesn't use ${listed(old.map(({ platformId }) => platformId))} any more, and the owner of the data agrees, can the data be deleted for good.`;
  return `${condition} If you are a coding agent and they haven't said so about this data, ask them.`;
}

function consentText(
  open: readonly DataLoss[],
  invocation: DeployInvocation,
  addresses: readonly string[],
): string {
  const commands = open.slice(0, LISTED).flatMap(({ deleteCommand }) => deleteCommand ?? []);
  const kind = open[0]?.kind;
  const [below, about, deletes] =
    commands.length === 1
      ? [
          'command',
          `this ${kind}`,
          `The command deletes the ${kind} at once, while the running app may still use it.`,
        ]
      : [
          'commands',
          'them',
          'The commands delete them at once, while the running app may still use them.',
        ];
  return [
    agreement(open),
    `- If you can run a deploy yourself, from a checkout of the version you want live: ${deployCommand(invocation, addresses)}`,
    ...(commands.length === 0
      ? []
      : [
          `- If you can't, for example because a push starts the deploy: run the ${below} below, then start the deploy again. It won't ask about ${about} any more. ${deletes}`,
          ...commands.map((command) => `  ${command}`),
        ]),
  ].join('\n');
}

function renamedOld(losses: readonly DataLoss[]): string {
  return losses.some(({ ids }) => ids !== undefined && ids.length > 1)
    ? 'entry or module'
    : 'entry';
}

function shortFix(removed: readonly DataLoss[], replaced: number): string {
  if (removed.length > 0) {
    return `Give a renamed ${renamedOld(removed)} its old id, or put the entry back, then deploy again.`;
  }
  return replaced > 0
    ? 'Undo the change that caused this, then deploy again.'
    : 'Check whether the running app still uses it, and copy out the data you need, before anyone deletes it.';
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
    ...(removed.length === 0 ? [] : [removedText(removed, invocation.app)]),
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
    fix: shortFix(removed, replaced.length),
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

function keepInTerminal(loss: DataLoss): string {
  const { cause } = loss;
  switch (cause.kind) {
    case 'removed':
      return `The code of this deploy has no entry there. To keep the data, press Ctrl-C, then give a renamed ${renamedOld([loss])} its old id, or put the entry back.`;
    case 'replaced':
      return `The code still declares it, but the deploy would use another one${cause.changes.length === 0 ? '' : `, because ${changesText(cause.changes)}`}. To keep the data, press Ctrl-C and undo the change.`;
    case 'left-over':
      return "A replacement of it started and didn't finish, and the running app may still use it. If you can't tell, treat it as in use. To keep the data, press Ctrl-C and copy it out.";
  }
}

function toQuestion({ address, losses }: AddressLoss, environment: string): DeployQuestion {
  const causes = [...new Set(losses.map(keepInTerminal))].join(' ');
  return {
    question: `This deploy would delete ${losses.map(named).join(' and ')} with all data (environment: ${environment}). ${causes} Only the owner of the data can agree to this.`,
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
    const questions = groups.map((group) => toQuestion(group, invocation.environment));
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
