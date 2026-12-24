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
import { createTestCli, mintTestJwt } from '@prisma/cli-engine/testing';
import * as Layer from 'effect/Layer';
import type { Converge, DataLoss, ProtectedData } from '../../converge-in-process.ts';
import { type DeployInput, deployWithDeps } from '../../operations/deploy.ts';
import type { OperationDeps } from '../../operations/shared.ts';
import { createOperationsDouble } from '../../testing/operations-double.ts';
import { reportingConvergeEntry } from '../../testing/reporting-converge-entry.ts';
import { createComposerFamily } from '../family.ts';
import { mountAsHost } from './host-mount.ts';

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (text: string): string => text.replace(ANSI, '');

const coreIndex = path.resolve(import.meta.dir, '../../../../../1-core/core/src/exports/index.ts');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-data-loss-')));
const entry = path.join(dir, 'module.ts');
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
  keepAddress:
    "In code: provision(<the renamed entry>, { id: 'catalog' }). In config(): <new key>: prismaPostgres({ id: 'catalog' }).",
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
  readonly atRisk?: readonly ProtectedData[];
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

The code of this deploy has nothing at the address shop.catalog. An address is the app's name, the modules around the entry, and the entry's id, which is its name or key unless the code sets one.

To keep the data, choose the line that fits, then deploy again:
- Renamed: keep the new name and set the old id. In code: provision(<the renamed entry>, { id: 'catalog' }). In config(): <new key>: prismaPostgres({ id: 'catalog' }).
- Moved to another module, or removed by mistake: put it back where it was.
- Deployed from another folder, repository or branch than the live app: deploy the right one.
Any other address starts with an empty database, because Composer can't move data.

To delete the data for good, the owner of the data has to agree first. If you are a coding agent and they haven't said so about this data, ask them.
- With the app's code at hand: prisma deploy --environment production --entry ${entry} --delete shop.catalog
- Without it, for example when a push starts the deploy: the next command deletes the database at once, while the live app may still use it. Then start the deploy again.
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
          label:
            'Set the old id on a renamed entry, or put the entry back, and deploy again. The message says how.',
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

  test('a printed command repeats --name and quotes what a shell would split', async () => {
    const { operate } = harness({ losses: [{ ...catalog, address: 'my-shop.catalog' }] });
    const result = await operate({ name: 'my-shop', environment: "pr's", entry });

    expect(result.ok ? '' : result.failure.code).toBe('DEPLOY.ENVIRONMENT_INVALID');
    const valid = await operate({ name: 'my-shop', environment: 'feature/a&b' });
    expect(valid.ok ? '' : valid.failure.message).toContain(
      `prisma deploy --environment 'feature/a&b' --name my-shop --entry ${entry} --delete my-shop.catalog`,
    );
  });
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
    expect(plain(result.stderr)).toContain('would delete database shop.catalog (db_123)');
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

  test('two generations at one address are one question that lists both', async () => {
    const earlier: DataLoss = { ...catalog, platformId: 'db_old', cause: { kind: 'left-over' } };
    const { operate, applied } = harness({ losses: [catalog, earlier] });
    const subjects: string[] = [];
    const result = await operate({
      answerQuestions: async (questions) => {
        subjects.push(...questions.map(({ subject }) => subject));
        expect(questions[0]?.question).toContain('db_123');
        expect(questions[0]?.question).toContain('db_old');
        return questions.map(({ subject }) => ({ verb: 'delete', text: subject }));
      },
    });

    expect(result.ok).toBe(true);
    expect(subjects).toEqual(['shop.catalog']);
    expect(applied()).toBe(1);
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

  test('a leftover says so, and does not say that the live app uses it', async () => {
    const message = await messageFor([{ ...catalog, cause: { kind: 'left-over' } }]);

    expect(message).toContain('left over from a replacement that did not finish');
    expect(message).not.toContain('live app');
  });

  test('more than ten: the first ten and a count, all of them in meta, and a build still gets the ways to keep them', async () => {
    const losses = Array.from({ length: 14 }, (_, index): DataLoss => {
      const id = `db_${String(index).padStart(28, '0')}`;
      return {
        ...catalog,
        address: `shop.a-module-with-a-long-name.database${String(index).padStart(2, '0')}`,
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
    expect(result.failure.message).toContain('with one --delete for each of the 14 addresses');
    expect(result.failure.meta?.['unanswered']).toHaveLength(14);
    expect(build).toContain('- Deployed from another folder');
    expect(build).toContain('the owner of the data has to agree first');
  });
});

describe('data no deploy may delete', () => {
  const inUse: ProtectedData = {
    ...catalog,
    cause: { kind: 'left-over' },
    protection: 'in-use',
  };

  test('is refused with --delete too, asks nothing, and shows no way to delete it', async () => {
    const { run, applied, outcomes } = harness({ atRisk: [inUse] });
    const result = await run(['--delete', 'shop.catalog'], TERMINAL);
    const printed = plain(result.stderr);

    expect(result.exitCode).toBe(2);
    expect(printed).toContain(
      '[DEPLOY.LIVE_DATA_AT_RISK] This deploy would delete data that the app still uses',
    );
    expect(printed).toContain('database shop.catalog (db_123)');
    expect(printed).toContain('Nothing was changed');
    expect(printed).toContain('Prisma support');
    expect(printed).not.toContain('postgres delete');
    expect(printed).not.toContain('--delete');
    expect(applied()).toBe(0);
    expect(outcomes[0]?.failingStep).toBe('DEPLOY.LIVE_DATA_AT_RISK');
    expect(outcomes[0]?.errorMessage).toContain('Prisma support');
  });

  test('a project is refused with its own reason', async () => {
    const { operate } = harness({
      atRisk: [
        {
          address: 'shop',
          kind: 'project',
          platformId: 'proj_1',
          cause: { kind: 'removed' },
          protection: 'never-deleted',
        },
      ],
    });
    const result = await operate();

    expect(result.ok ? '' : result.failure.message).toContain('everything inside it would go too');
  });
});
