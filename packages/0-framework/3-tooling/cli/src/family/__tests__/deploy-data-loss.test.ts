/**
 * `prisma deploy` when its plan would delete data: the question, the flags and the refusals, through
 * the real engine and the real operation. The converge is a stand-in that reports what the plan
 * would delete; the target package's `data-loss-apply.test.ts` runs the real one.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ContainerDescriptor, PrismaAppConfig, RunOutcome } from '@internal/core/config';
import { lower } from '@internal/core/deploy';
import { devState, localTargetProviders } from '@internal/core/local-target';
import { CliStructuredError } from '@prisma/cli-engine/protocol';
import { createTestCli, mintTestJwt } from '@prisma/cli-engine/testing';
import * as Layer from 'effect/Layer';
import type { Converge, DataAtRisk, DataLoss } from '../../converge-in-process.ts';
import { type DeployInput, deployWithDeps } from '../../operations/deploy.ts';
import type { OperationDeps } from '../../operations/shared.ts';
import { createOperationsDouble } from '../../testing/operations-double.ts';
import { reportingConvergeEntry } from '../../testing/reporting-converge-entry.ts';
import { promptDeployQuestions } from '../commands/deploy.ts';
import { createComposerFamily } from '../family.ts';
import { mountAsHost } from './host-mount.ts';

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (text: string): string => text.replace(ANSI, '');

const coreIndex = path.resolve(import.meta.dir, '../../../../../1-core/core/src/exports/index.ts');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-data-loss-')));
const entry = path.join(dir, 'module.ts');
const printedEntry = process.platform === 'win32' ? `"${entry}"` : entry;
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop' }));
fs.writeFileSync(path.join(dir, 'prisma.config.ts'), 'export default {};\n');
fs.writeFileSync(
  entry,
  [
    `import { module, service } from ${JSON.stringify(coreIndex)};`,
    "export default module('shop', {}, ({ provision }) => {",
    "  provision(service({ name: 'web', extension: 'fixture', type: 'fixture/compute', inputs: {}, params: {},",
    "    build: { extension: 'fixture', type: 'node', module: import.meta.url, entry: 'server.js' } }), { id: 'web' });",
    '  return {};',
    '});',
  ].join('\n'),
);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const catalog: DataLoss = {
  address: 'shop.catalog',
  kind: 'database',
  platformId: 'db_123',
  cause: { kind: 'removed' },
  deleteCommand: 'prisma postgres delete db_123 --project proj_1 --confirm db_123',
};
const files: DataLoss = {
  address: 'shop.files',
  kind: 'bucket',
  platformId: 'bkt_9',
  cause: { kind: 'removed' },
  deleteCommand: 'prisma bucket delete bkt_9 --confirm bkt_9',
};

const unused = () => {
  throw new Error('the converge is a stand-in, so no descriptor body runs');
};

interface Plan {
  readonly losses?: readonly DataLoss[];
  readonly atRisk?: readonly DataAtRisk[];
}

function harness(plan: Plan, options: { readonly dataResources?: false } = {}) {
  const outcomes: RunOutcome[] = [];
  let containers = 0;
  let applied = 0;
  const container: ContainerDescriptor = {
    ensure: async (input) => {
      containers += 1;
      return { input, serialize: () => JSON.stringify(input) };
    },
    locate: async () => undefined,
    remove: async () => {},
    deserialize: (serialized) => ({ input: JSON.parse(serialized), serialize: () => serialized }),
  };
  const config: PrismaAppConfig = {
    extensions: [
      {
        id: 'fixture',
        nodes: {
          'fixture/compute': {
            kind: 'service',
            provision: unused,
            serialize: unused,
            package: unused,
            deploy: unused,
          },
          node: { kind: 'build', assemble: unused },
        },
        container,
        providers: () => Layer.empty,
        ...(options.dataResources === false ? {} : { dataResources: {} }),
        reporter: {
          begin: async () => ({
            childEnv: () => ({}),
            attach: async () => {},
            finish: async (outcome) => {
              outcomes.push(outcome);
            },
          }),
        },
      },
    ],
    state: { extension: 'fixture', create: () => Layer.empty as never },
  };
  const converge: Converge = async ({ dataLoss }) => {
    if (plan.atRisk !== undefined) return { kind: 'data-at-risk', resources: plan.atRisk };
    if (dataLoss !== 'permitted') {
      try {
        await dataLoss.approve(plan.losses ?? []);
      } catch (error) {
        return { kind: 'declined', error };
      }
    }
    applied += 1;
    return { kind: 'applied' };
  };
  const deploy = (input: DeployInput, deps: OperationDeps = {}) =>
    deployWithDeps(input, {
      ...deps,
      runAssembler: async () => ({ dir, entry: 'server.js' }),
      appConvergeEntry: reportingConvergeEntry({ lower, localTargetProviders, devState, converge }),
    });
  const family = createComposerFamily({
    operations: { ...createOperationsDouble({}).operations, deploy },
  });
  const cli = createTestCli({
    commandFamilies: [family],
    ...mountAsHost(family),
    config: { deploy: config },
    environmentCredential: {
      token: mintTestJwt({
        sub: 'user_1',
        workspace_id: 'ws_1',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
      refreshToken: undefined,
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
  const run = (args: readonly string[], opts: Parameters<typeof cli.run>[1] = {}) =>
    cli.run(['deploy', '--entry', entry, ...args], { cwd: dir, ...opts });
  return {
    run,
    /** The operation as a host calls it, without the command. */
    operate: (input: Partial<DeployInput> = {}) =>
      deploy({
        entry,
        cwd: dir,
        config: { value: config, file: path.join(dir, 'prisma.config.ts') },
        ...input,
      }),
    outcomes,
    applied: () => applied,
    containers: () => containers,
  };
}

const TERMINAL = { isTty: { stdin: true, stdout: true, stderr: true } } as const;

const REFUSAL = `This deploy would delete a database and all its data, so it stopped before changing any resource (environment: production):
- database shop.catalog (db_123)

The code of this deploy has no entry at the address shop.catalog. An address joins the app's name, any modules, and the entry's id, or its name or key if it has no id.

To keep the data, choose the line that fits, then deploy again:
- Renamed: keep the new name and give the entry the id 'catalog': provision(<the renamed entry>, { id: 'catalog' }), or add id: 'catalog' to its options in a config() object.
- Moved to another module, or removed by mistake: put it back where it was.
- Deployed the wrong folder, repository or branch to this environment: deploy the right one.
- Another app already has the name shop, and shop.catalog belongs to that app: give this one another name, in its code or with --name.
At any other address the deploy creates a new, empty database. Composer can't move data.

To delete the data for good, the owner of the data has to agree first. If you are a coding agent and they haven't said so about this data, ask them.
- If you can run a deploy yourself, from a checkout of the version you want live: prisma deploy --environment production --entry ${printedEntry} --delete shop.catalog
- If you can't, for example because a push starts the deploy: run the command below, then start the deploy again. The deploy won't ask about this one any more. The command deletes it at once, while the running app may still use it.
  prisma postgres delete db_123 --project proj_1 --confirm db_123`;

describe('a deploy that would delete a database, with nobody to ask', () => {
  test('the refusal is the same whole text in the terminal output, in --json and in the build', async () => {
    const human = harness({ losses: [catalog] });
    const printed = await human.run([]);
    expect(printed.exitCode).toBe(2);
    expect(plain(printed.stderr)).toContain(`[CLI.CONSENT_REQUIRED] ${REFUSAL}\n`);
    expect(human.applied()).toBe(0);

    const json = harness({ losses: [catalog] });
    const framed = await json.run(['--json']);
    expect(framed.exitCode).toBe(2);
    expect(framed.envelope).toMatchObject({
      ok: false,
      exitCode: 2,
      error: {
        code: 'CLI.CONSENT_REQUIRED',
        summary: REFUSAL,
        meta: {
          subject: 'shop.catalog',
          verbs: ['delete'],
          unanswered: [{ subject: 'shop.catalog', verbs: ['delete'] }],
          resources: [{ address: 'shop.catalog', kind: 'database', platformId: 'db_123' }],
        },
      },
      nextActions: [
        {
          kind: 'user-choice',
          label: 'To keep the data, choose the line above that fits, then deploy again.',
        },
      ],
    });

    for (const { outcomes } of [human, json]) {
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.failingStep).toBe('CLI.CONSENT_REQUIRED');
      expect(outcomes[0]?.cancelled).toBe(false);
      expect(outcomes[0]?.errorMessage).toBe(REFUSAL);
      expect(outcomes[0]?.errorMessageWithin(5000)).toBe(REFUSAL);
    }
  });

  test('--yes does not answer it, not even in a terminal', async () => {
    const { run, applied } = harness({ losses: [catalog] });
    const result = await run(['--yes'], TERMINAL);

    expect(result.exitCode).toBe(2);
    expect(plain(result.stderr)).toContain('[CLI.CONSENT_REQUIRED] This deploy would delete');
    expect(applied()).toBe(0);
  });

  test('the operation without an answer callback refuses with the same text', async () => {
    const { operate, applied } = harness({ losses: [catalog] });
    const result = await operate();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe('CLI.CONSENT_REQUIRED');
    expect(result.failure.message).toBe(REFUSAL);
    expect(applied()).toBe(0);
  });

  test.each(['feature/a,b', "pr's"])(
    'a printed command repeats --name and quotes the environment %p',
    async (environment) => {
      const { operate } = harness({ losses: [{ ...catalog, address: 'my-shop.catalog' }] });
      const result = await operate({ name: 'my-shop', environment });
      expect(result.ok ? '' : result.failure.message).toContain(
        `live: prisma deploy --environment "${environment}" --name my-shop --entry ${printedEntry} --delete my-shop.catalog\n`,
      );
    },
  );

  test.each(['x$(calc)', 'x"&calc&"', 'x&calc', 'pr$team'])(
    'a printed command leaves the environment %p for the reader to fill in',
    async (environment) => {
      const { operate } = harness({ losses: [catalog] });
      const result = await operate({ environment });
      expect(result.ok ? '' : result.failure.message).toContain(
        `live (put the real value in place of <environment>, quoted for your shell): prisma deploy --environment <environment> --entry ${printedEntry} --delete shop.catalog\n`,
      );
    },
  );
});

describe('--delete', () => {
  test('naming everything lets the deploy go on', async () => {
    const { run, applied } = harness({ losses: [catalog, files] });
    const result = await run(['--delete', 'shop.catalog', '--delete', 'shop.files']);

    expect(plain(result.stderr)).not.toContain('✘');
    expect(result.exitCode).toBe(0);
    expect(applied()).toBe(1);
  });

  test('naming some lists only the others, with a command that names them all', async () => {
    const { run, applied } = harness({ losses: [catalog, files] });
    const result = await run(['--delete', 'shop.catalog', '--json']);

    expect(result.exitCode).toBe(2);
    expect(result.envelope).toMatchObject({
      error: {
        code: 'CLI.CONSENT_REQUIRED',
        meta: { unanswered: [{ subject: 'shop.files', verbs: ['delete'] }] },
      },
    });
    const { summary } = (result.envelope as unknown as { error: { summary: string } }).error;
    expect(summary).toStartWith('This deploy would delete a bucket and all its data');
    expect(summary).not.toContain('database shop.catalog');
    expect(summary).toContain('--delete shop.catalog --delete shop.files');
    expect(applied()).toBe(0);
  });

  test('a mistyped address is reported beside the refusal', async () => {
    const { run } = harness({ losses: [catalog] });
    const result = await run(['--delete', 'shop.catalgo']);

    expect(result.exitCode).toBe(2);
    expect(plain(result.stderr)).toContain('[CLI.CONSENT_REQUIRED]');
    expect(plain(result.stderr)).toContain(
      '--delete shop.catalgo names nothing this deploy would delete.',
    );
  });

  test('a secret that was pasted as the address is hidden, whether or not something else is deleted', async () => {
    const secret = 'a-long-credential-value';
    process.env['TEST_API_KEY'] = secret;
    try {
      for (const losses of [[], [catalog]]) {
        const { run } = harness({ losses });
        for (const format of [[], ['--json']]) {
          const { stdout, stderr } = await run(['--delete', secret, ...format]);
          expect(stdout + stderr).toContain('[redacted]');
          expect(stdout + stderr).not.toContain(secret);
        }
      }
    } finally {
      delete process.env['TEST_API_KEY'];
    }
  });

  test('naming something the deploy would not delete fails before anything is applied', async () => {
    for (const losses of [[], [catalog]]) {
      const { run, applied, outcomes } = harness({ losses });
      const named = losses.flatMap(({ address }) => ['--delete', address]);
      const result = await run([...named, '--delete', 'shop.old', '--json']);

      expect(result.exitCode).toBe(2);
      expect(result.envelope).toMatchObject({
        error: { code: 'CLI.CONSENT_UNUSED' },
        nextActions: [
          { label: 'Remove the flag, or spell the subject the way the command names it.' },
        ],
      });
      expect(applied()).toBe(0);
      expect(outcomes[0]?.failingStep).toBe('CLI.CONSENT_UNUSED');
    }
  });
});

describe('a refusal of the engine is never a yes', () => {
  for (const [name, options] of [
    ['has no meta', undefined],
    ['has another shape', { meta: { unanswered: 'shop.catalog' } }],
    ['names nothing', { meta: { unanswered: [] } }],
    ['lists something without a subject', { meta: { unanswered: [{ address: 'shop.files' }] } }],
    [
      'names a subject nobody asked about',
      { meta: { unanswered: [{ subject: 'shop.files' }, { subject: 'shop.other' }] } },
    ],
  ] as const) {
    test(`when it ${name}, every question stays open and nothing is applied`, async () => {
      const { operate, applied } = harness({ losses: [catalog, files] });
      const { answer } = promptDeployQuestions({
        statements: async () => {
          throw new CliStructuredError('CLI.CONSENT_REQUIRED', 'refused', options);
        },
      });
      const result = await operate({ answerQuestions: answer });

      expect(result.ok ? undefined : result.failure.meta?.['unanswered']).toEqual([
        { subject: 'shop.catalog', verbs: ['delete'] },
        { subject: 'shop.files', verbs: ['delete'] },
      ]);
      expect(applied()).toBe(0);
    });
  }
});

describe('a terminal', () => {
  test('asks about each address, and `delete` answers', async () => {
    const { run, applied } = harness({ losses: [catalog, files] });
    const result = await run([], { ...TERMINAL, answers: ['delete', 'delete shop.files'] });

    expect(plain(result.stderr)).not.toContain('✘');
    expect(result.exitCode).toBe(0);
    expect(applied()).toBe(1);
  });

  test('Enter, y and another address do not answer', async () => {
    for (const answer of ['', 'y', 'delete shop.files']) {
      const { run, applied } = harness({ losses: [catalog] });
      const result = await run([], { ...TERMINAL, answers: [answer] });

      expect(result.exitCode).toBe(2);
      expect(plain(result.stderr)).toContain('CLI.PROMPT_INVALID');
      expect(applied()).toBe(0);
    }
  });

  test('ending the input cancels the deploy: exit 3, and the build is cancelled, not failed', async () => {
    const { run, applied, outcomes } = harness({ losses: [catalog] });
    const result = await run([], { ...TERMINAL, stdin: '' });

    expect(result.exitCode).toBe(3);
    expect(plain(result.stderr)).toContain('CLI.PROMPT_CANCELLED');
    expect(plain(result.stderr)).toContain(
      'would delete database shop.catalog (db_123) with all data (environment: production).',
    );
    expect(plain(result.stderr)).toContain('Only the owner of the data can agree to this.');
    expect(applied()).toBe(0);
    expect(outcomes[0]?.cancelled).toBe(true);
  });
});

describe('the operation', () => {
  test('calls the callback once with an empty list when nothing would be lost', async () => {
    const { operate, applied } = harness({ losses: [] });
    const asked: number[] = [];
    const result = await operate({
      answerQuestions: async (questions) => {
        asked.push(questions.length);
        return [];
      },
    });

    expect(result.ok).toBe(true);
    expect(asked).toEqual([0]);
    expect(applied()).toBe(1);
  });

  test('one that an unfinished deploy left behind, and each of two at one address, needs its ID in the name', async () => {
    const old: DataLoss = { ...catalog, platformId: 'db_old', cause: { kind: 'left-over' } };
    const { operate, applied } = harness({ losses: [catalog, old] });
    const result = await operate({
      answerQuestions: async (questions) => {
        expect(questions.map(({ subject, resources }) => [subject, resources])).toEqual([
          [
            'shop.catalog:db_123',
            [{ kind: 'database', platformId: 'db_123', cause: catalog.cause }],
          ],
          ['shop.catalog:db_old', [{ kind: 'database', platformId: 'db_old', cause: old.cause }]],
        ]);
        return questions.map(({ subject }) => ({ verb: 'delete', text: subject }));
      },
    });
    expect(result.ok).toBe(true);
    expect(applied()).toBe(1);

    for (const [losses, given, asked] of [
      [[old], 'shop.catalog', 'shop.catalog:db_old'],
      [[catalog, old], 'shop.catalog:db_123', 'shop.catalog:db_old'],
      [[catalog, old], 'shop.catalog:db_old', 'shop.catalog:db_123'],
    ] as const) {
      const { run, applied: ran } = harness({ losses });
      const refused = await run(['--delete', given, '--json']);
      expect(refused.envelope).toMatchObject({
        error: {
          code: 'CLI.CONSENT_REQUIRED',
          meta: { unanswered: [{ subject: asked, verbs: ['delete'] }] },
        },
      });
      expect(ran()).toBe(0);
    }
  });

  test('the address alone answers for neither of two databases that were at it', async () => {
    const second: DataLoss = { ...catalog, platformId: 'db_second' };
    const { run, applied } = harness({ losses: [catalog, second] });

    const result = await run(['--delete', 'shop.catalog', '--json']);

    expect(result.envelope).toMatchObject({
      error: {
        code: 'CLI.CONSENT_REQUIRED',
        meta: {
          unanswered: [
            { subject: 'shop.catalog:db_123', verbs: ['delete'] },
            { subject: 'shop.catalog:db_second', verbs: ['delete'] },
          ],
        },
      },
    });
    expect(applied()).toBe(0);
  });

  test('having agreed to an old resource does not agree to the current one, when the code changed since', async () => {
    const { run, applied } = harness({ losses: [catalog] });
    const result = await run(['--delete', 'shop.catalog:db_old', '--json']);

    expect(result.exitCode).toBe(2);
    expect(applied()).toBe(0);
  });

  test('an ordinary error from the callback rejects, and nothing is applied', async () => {
    const { operate, applied, outcomes } = harness({ losses: [catalog] });
    const deploy = operate({
      answerQuestions: async () => {
        throw new Error('the bot is offline');
      },
    });

    await expect(deploy).rejects.toThrow('the bot is offline');
    expect(applied()).toBe(0);
    expect(outcomes[0]?.ok).toBe(false);
  });

  test('an answer that names another address, or a verb of a later release, does not count', async () => {
    for (const answer of [
      { verb: 'delete', text: 'shop.files' },
      { verb: 'rename', text: 'shop.catalog' },
    ]) {
      const { operate, applied } = harness({ losses: [catalog] });
      const result = await operate({ answerQuestions: async () => [answer] });

      expect(result.ok ? '' : result.failure.code).toBe('CLI.CONSENT_REQUIRED');
      expect(applied()).toBe(0);
    }
  });

  test('refuses an extension that does not say which resources hold data, before it makes a container', async () => {
    const { operate, containers } = harness({}, { dataResources: false });
    const result = await operate();

    expect(result.ok ? '' : result.failure.code).toBe('DEPS.EXTENSION_INCOMPATIBLE');
    expect(result.ok ? '' : result.failure.message).toContain('fixture');
    expect(containers()).toBe(0);
  });
});

describe('the text', () => {
  const messageFor = async (losses: readonly DataLoss[]): Promise<string> => {
    const result = await harness({ losses }).operate();
    return result.ok ? '' : result.failure.message;
  };

  test('a replacement names the setting that changed and how to go back', async () => {
    const message = await messageFor([
      {
        ...catalog,
        cause: { kind: 'replaced', changes: [{ name: 'project', from: 'proj_1', to: 'proj_2' }] },
      },
    ]);

    expect(message).toContain(
      'The code still declares shop.catalog, but the deploy would delete its database db_123 and use another one, because `project` changes from proj_1 to proj_2.',
    );
    expect(message).toContain('undo the change that caused this');
    expect(message).not.toContain('has nothing at');
  });

  test('a resource that an unfinished deploy left behind: it can hold the data, the app may use it, and never undo the change', async () => {
    const old: DataLoss = { ...catalog, platformId: 'db_100', cause: { kind: 'left-over' } };
    const message = await messageFor([old]);

    for (const sentence of [
      "An earlier deploy didn't finish and left db_100 behind, another database of shop.catalog. It can be the one with the data, and the running app may still use it. Check that first. If you can't tell, treat it as in use and send this message to Prisma support.",
      'copy it out before you agree',
      "Only when you know that the app doesn't use db_100 any more, and the owner of the data agrees, can the data be deleted for good.",
      '--delete shop.catalog:db_100',
      'The command deletes it at once, while the running app may still use it.',
    ]) {
      expect(message).toContain(sentence);
    }
    expect(message).not.toContain('undo the change');

    const questions: string[] = [];
    await harness({ losses: [old] }).operate({
      answerQuestions: async (asked) => {
        questions.push(...asked.map(({ question }) => question));
        return [];
      },
    });
    expect(questions).toEqual([
      expect.stringContaining(
        'It can be the one with the data, and the running app may still use it.',
      ),
    ]);
  });

  test('a renamed module gets its own id, first, because its line can keep many databases', async () => {
    const message = await messageFor([{ ...catalog, address: 'shop.media.storage.db' }]);

    expect(message).toContain(
      [
        '- Renamed: keep the new name and give what you renamed its old id:',
        "  - the module media: provision(<the module>, { id: 'media' })",
        "  - the module storage: provision(<the module>, { id: 'storage' })",
        "  - the database shop.media.storage.db: provision(<the database>, { id: 'db' })",
        '- Moved',
      ].join('\n'),
    );
  });

  test('every database has its line, and only the first shows how the code gives an id', async () => {
    const message = await messageFor([
      catalog,
      { ...catalog, address: 'shop.invoices' },
      { ...catalog, address: 'shop.orders' },
    ]);

    expect(message).toContain(
      [
        '- Renamed: keep the new name and give each entry its old id:',
        "  - shop.catalog: provision(<the renamed entry>, { id: 'catalog' }), or add id: 'catalog' to its options in a config() object",
        "  - shop.invoices: the id 'invoices'",
        "  - shop.orders: the id 'orders'",
        '- Moved',
      ].join('\n'),
    );
  });

  test('ten databases in one renamed module: the module comes first, and what is cut is counted', async () => {
    const message = await messageFor(
      Array.from({ length: 10 }, (_, index) => ({
        ...catalog,
        address: `shop.store.db${index}`,
        platformId: `db_${index}`,
      })),
    );
    const list = message
      .slice(message.indexOf('- Renamed'), message.indexOf('- Moved'))
      .split('\n');

    expect(list.slice(0, 4)).toEqual([
      '- Renamed: keep the new name and give what you renamed its old id:',
      "  - the module store: provision(<the module>, { id: 'store' })",
      "  - the database shop.store.db0: provision(<the database>, { id: 'db0' })",
      "  - the database shop.store.db1: the id 'db1'",
    ]);
    expect(list.at(-2)).toBe('  - and 1 more');
  });

  test('deleting by hand: the text says when the deploy will stop again for the rest', async () => {
    const { deleteCommand: _none, ...withoutCommand } = files;

    expect(await messageFor([catalog, files])).toContain(
      "The deploy won't ask about these any more. The",
    );
    expect(await messageFor([catalog, withoutCommand])).toContain(
      "The deploy won't ask about this one any more, but it will stop again for the other 1.",
    );
  });

  test('a secret value that Composer knows is hidden in the refusal and in the question', async () => {
    const secret = 'a-long-credential-value';
    process.env['TEST_API_KEY'] = secret;
    try {
      const questions: string[] = [];
      const result = await harness({
        losses: [
          {
            ...catalog,
            cause: { kind: 'replaced', changes: [{ name: 'key', from: secret, to: 'other' }] },
          },
        ],
      }).operate({
        answerQuestions: async (asked) => {
          questions.push(...asked.map(({ question }) => question));
          return [];
        },
      });

      expect(result.ok ? '' : result.failure.message).toContain('from [redacted] to other');
      expect(questions.join()).toContain('from [redacted] to other');
    } finally {
      delete process.env['TEST_API_KEY'];
    }
  });

  test('more than ten: the first ten and a count, all of them in meta, and a build still gets the ways to keep them', async () => {
    const losses = Array.from({ length: 14 }, (_, index): DataLoss => {
      const id = `db_${String(index).padStart(28, '0')}`;
      return {
        ...catalog,
        address: `shop.moduleWithALongName${index}.database${index}`,
        platformId: id,
        deleteCommand: `prisma postgres delete ${id} --project proj_cmabc123def456ghi789jkl0 --confirm ${id}`,
      };
    });
    const { operate, outcomes } = harness({ losses });
    const result = await operate();
    if (result.ok) throw new Error('refused');
    const build = outcomes[0]?.errorMessageWithin(5000) ?? '';

    expect(result.failure.message).toContain('would delete 14 databases and all their data');
    expect(result.failure.message).toContain('- and 4 more');
    expect(result.failure.message).toContain(
      '--delete <address>, with one --delete for each of the 14\n',
    );
    expect(result.failure.meta?.['unanswered']).toHaveLength(14);
    expect(result.failure.message).toContain('but it will stop again for the other 4.');
    expect(build).toContain('- Deployed the wrong folder');
    expect(build).toContain('the owner of the data has to agree first');
  });

  test('more than ten with one left behind: the command shows how to name that one', async () => {
    const message = await messageFor([
      ...Array.from({ length: 10 }, (_, index) => ({
        ...catalog,
        address: `shop.db${index}`,
        platformId: `db_${index}`,
      })),
      { ...catalog, platformId: 'db_100', cause: { kind: 'left-over' } },
    ]);

    expect(message).toContain(
      '--delete <address>, with one --delete for each of the 11. For one that an earlier deploy left behind, and where two have the same address, add the ID: --delete shop.catalog:db_100\n',
    );
  });

  test('two databases of another app of the same name', async () => {
    expect(await messageFor([catalog, files])).toContain(
      '- Another app already has the name shop, and these belong to that app: give this one another name',
    );
  });
});

describe('data the app goes on using', () => {
  const inUse: DataAtRisk = { ...catalog, cause: { kind: 'left-over' }, row: 'catalog-db' };

  test('is refused with --delete too, asks nothing, and shows no way to delete it', async () => {
    const { run, applied, outcomes } = harness({ atRisk: [inUse] });
    const result = await run(['--delete', 'shop.catalog'], TERMINAL);
    const printed = plain(result.stderr);

    expect(result.exitCode).toBe(2);
    expect(printed).toContain(
      '[DEPLOY.LIVE_DATA_AT_RISK] This deploy would delete data that the app still uses',
    );
    for (const part of [
      'database shop.catalog (db_123)',
      'Nothing was changed',
      "Don't delete anything by hand",
      'Prisma support',
      'the row catalog-db lists db_123',
    ]) {
      expect(printed).toContain(part);
    }
    expect(printed).not.toContain('postgres delete');
    expect(printed).not.toContain('--delete');
    expect(applied()).toBe(0);
    expect(outcomes[0]?.failingStep).toBe('DEPLOY.LIVE_DATA_AT_RISK');
    expect(outcomes[0]?.errorMessage).toContain('Prisma support');
  });

  test('a setting that would replace it with itself is named, and no record is called wrong', async () => {
    const { operate } = harness({
      atRisk: [
        {
          ...inUse,
          cause: {
            kind: 'replaced',
            changes: [{ name: 'region', from: 'us-east-1', to: 'eu-west-3' }],
          },
        },
      ],
    });
    const result = await operate();
    const message = result.ok ? '' : result.failure.message;

    expect(message).toContain(
      'with itself and then delete it, because `region` changes from us-east-1 to eu-west-3. Undo that change, then deploy again.',
    );
    expect(message).not.toContain('wrong');
    expect(message).not.toContain('Prisma support');
  });
});
