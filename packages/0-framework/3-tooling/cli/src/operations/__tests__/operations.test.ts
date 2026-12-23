/**
 * Drives the programmatic operations (deploy/destroy/log) end to end with the
 * same fakes run.test.ts uses at the RunDeps seams — no argv, no console, no
 * exit codes. Every operation call runs inside `silently()`, which fails the
 * test if the operation itself writes to the console: rendering belongs to
 * the host.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Graph, GraphCheckError, type ServiceNode } from '@internal/core';
import type {
  ContainerDescriptor,
  ContainerInstance,
  ExtensionDescriptor,
  LocateContainerInput,
  PrismaAppConfig,
  RunOutcome,
  UnsetPlatformVariable,
} from '@internal/core/config';
import { type LowerOptions, lower, nodeAddresses } from '@internal/core/deploy';
import {
  devState,
  type LocalTargetAttachment,
  type LocalTargetCurrentApp,
  type LocalTargetDescriptor,
  localTargetProviders,
} from '@internal/core/local-target';
import { CliStructuredError } from '@internal/foundation/errors';
import { notOk, okVoid } from '@internal/foundation/result';
import node from '@internal/node';
import { assemble as assembleNode } from '@internal/node/control';
import * as Layer from 'effect/Layer';
import { type AppConvergeEntry, HOST_COMPOSER_VERSION } from '../../app-converge.ts';
import type { BeforeAssemble } from '../../before-assemble.ts';
import type { ComposerConfigSource } from '../../composer-config.ts';
import { dotenv, environmentVariables } from '../../config-adapters.ts';
import { CONVERGE_CONTRACT } from '../../converge-contract.ts';
import type { Converge, ConvergeOutcome, ConvergeRequest } from '../../converge-in-process.ts';
import { loadEntry } from '../../load-entry.ts';
import type { AppIdentity } from '../../pipeline.ts';
import { SecretRedaction } from '../../redaction.ts';
import { RUN_REPORT_VERSION } from '../../run-report.ts';
import { reportingConvergeEntry } from '../../testing/reporting-converge-entry.ts';
import { unsetPlatformVariablesText } from '../../unset-platform-variables.ts';
import { type DeployEvent, deployWithDeps as deployWithRealDeps } from '../deploy.ts';
import { type DestroyEvent, type DestroyInput, destroyWithDeps } from '../destroy.ts';
import { type DevEvent, type DevInput, devWithDeps } from '../dev.ts';
import {
  convergeDevJob,
  type DevConvergeJob,
  type DevConvergeResult,
  type RunDevConverge,
  thrownResult,
} from '../dev-converge.ts';
import { devStop, devUrl } from '../dev-current.ts';
import { LOG_QUEUE_LIMIT } from '../execute-log.ts';
import { type LogLine, logWithDeps } from '../log.ts';
import { executorLoadFailure, type OperationDeps } from '../shared.ts';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs an operation and asserts it wrote NOTHING to the console — structured results only. */
async function silently<T>(run: () => Promise<T>): Promise<T> {
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
  let calls = 0;
  try {
    return await run();
  } finally {
    calls = logSpy.mock.calls.length + errorSpy.mock.calls.length + warnSpy.mock.calls.length;
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    expect(calls).toBe(0);
  }
}

const unused = () => {
  throw new Error('descriptor body must not run inside an operation — only coverage is checked');
};

interface ContainerCall {
  readonly op: 'ensure' | 'locate' | 'remove';
  readonly input: LocateContainerInput;
}

function makeFakeContainer(input: LocateContainerInput, alchemyStage?: string): ContainerInstance {
  return {
    input,
    ...(alchemyStage !== undefined ? { alchemyStage } : {}),
    serialize: () => JSON.stringify({ input }),
  };
}

function fakeContainerDescriptor(
  opts: {
    readonly calls?: ContainerCall[];
    readonly notFound?: boolean;
    readonly onRemove?: () => void;
    readonly alchemyStage?: string;
  } = {},
): ContainerDescriptor {
  const calls = opts.calls ?? [];
  return {
    ensure: async (input) => {
      calls.push({ op: 'ensure', input });
      return makeFakeContainer(input, opts.alchemyStage);
    },
    locate: async (input) => {
      calls.push({ op: 'locate', input });
      if (opts.notFound === true) return undefined;
      return makeFakeContainer(input, opts.alchemyStage);
    },
    remove: async (instance) => {
      calls.push({ op: 'remove', input: instance.input });
      opts.onRemove?.();
    },
    deserialize: (serialized) => {
      const parsed = JSON.parse(serialized) as { input: LocateContainerInput };
      return makeFakeContainer(parsed.input);
    },
  };
}

function fakeConfig(
  hooks: Partial<Pick<ExtensionDescriptor, 'teardown' | 'preflight' | 'reporter'>> = {},
  containerOpts: Parameters<typeof fakeContainerDescriptor>[0] = {},
): PrismaAppConfig {
  return {
    extensions: [
      {
        id: 'fixture-extension',
        nodes: {
          'fixture/compute': {
            kind: 'service',
            provision: unused,
            serialize: unused,
            package: unused,
            deploy: unused,
          },
          'fixture/variable': Object.assign(unused, { kind: 'resource' as const }),
        },
        container: fakeContainerDescriptor(containerOpts),
        ...(hooks.teardown !== undefined ? { teardown: hooks.teardown } : {}),
        ...(hooks.preflight !== undefined ? { preflight: hooks.preflight } : {}),
        ...(hooks.reporter !== undefined ? { reporter: hooks.reporter } : {}),
      },
      { id: 'fixture-build', nodes: { node: { kind: 'build', assemble: unused } } },
    ],
    // lower() builds the stack value eagerly; nothing here ever plans it.
    state: { extension: 'fixture-extension', create: () => Layer.empty as never },
  };
}

/** The config input an operation takes; `makeAppDir` writes the file, which these tests never evaluate. */
function composerConfig(value: PrismaAppConfig): ComposerConfigSource {
  return { value, file: 'prisma.config.ts' };
}

const coreIndex = path.resolve(
  import.meta.dir,
  '..',
  '..',
  '..',
  '..',
  '..',
  '1-core',
  'core',
  'src',
  'exports',
  'index.ts',
);

/** An app whose one service is `app`. With `secretsKey`, the service's input reads that app secrets key, so the graph names it. */
function makeAppDir(
  name = 'fixture-app',
  secretsKey?: string,
  factory: 'appRoot' | 'module' = 'appRoot',
): { dir: string; entryPath: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-cli-ops-')));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture-app' }));
  fs.writeFileSync(path.join(dir, 'prisma.config.ts'), 'export default { deploy: {} };\n');
  const entryPath = path.join(dir, 'service.ts');
  const reading = secretsKey !== undefined;
  fs.writeFileSync(
    entryPath,
    [
      `import { ${factory}, secretSource, service } from ${JSON.stringify(coreIndex)};`,
      '',
      `export default ${factory}(${JSON.stringify(name)}, ({ provision }) => {`,
      '  provision(',
      '    service({',
      "      name: 'app',",
      "      extension: 'fixture-extension',",
      "      type: 'fixture/compute',",
      '      inputs: {},',
      '      params: {},',
      ...(reading
        ? [
            "      input: { '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } },",
          ]
        : []),
      "      build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' },",
      '    }),',
      reading
        ? `    { id: 'app', input: { key: secretSource({ key: ${JSON.stringify(secretsKey)} }, { label: 'secret', secretsKey: ${JSON.stringify(secretsKey)} }) } },`
        : "    { id: 'app' },",
      '  );',
      '});',
      '',
    ].join('\n'),
  );
  return { dir, entryPath };
}

const fakeAssembler = async (node: ServiceNode) => ({
  dir: path.join(path.dirname(fileURLToPath(node.build.module ?? '')), 'dist', 'bundle'),
  entry: 'server.js',
});

/** A stand-in converge does not run Alchemy's apply, so the deployment report runs after it, as the apply would run it. */
function deployWithDeps(...[input, deps]: Parameters<typeof deployWithRealDeps>) {
  return deployWithRealDeps(
    input,
    deps.appConvergeEntry === undefined
      ? deps
      : { ...deps, appConvergeEntry: reportingConvergeEntry(deps.appConvergeEntry) },
  );
}

const APPLIED: ConvergeOutcome = { kind: 'applied' };
const FAILED: ConvergeOutcome = {
  kind: 'failed',
  reasons: [{ tag: 'ProviderError', message: 'the provider refused' }],
};

/** Core's own `lower` with a stand-in for Alchemy's plan and apply: deploy tests never run the real Alchemy here. */
function appConvergeEntry(converge: Converge): AppConvergeEntry {
  return { lower, converge, localTargetProviders, devState };
}

/**
 * Runs dev's converge in this thread through `entry`, as its worker would: a stubbed `lower` or
 * converge cannot cross to a worker. The job goes through `structuredClone`, so every test also
 * proves it can cross to one.
 */
function inThisThread(config: PrismaAppConfig, entry: AppConvergeEntry): RunDevConverge {
  return async (job, report, signal) => {
    const crossed = structuredClone(job);
    try {
      if (crossed.entry === undefined) throw new Error('these tests name an entry');
      const { root, files } = await loadEntry(crossed.entry, crossed.cwd);
      return await convergeDevJob(
        crossed,
        { config, root, entry, appFiles: files },
        report,
        signal,
      );
    } catch (error) {
      return thrownResult(error);
    }
  };
}

/** `devWithDeps`, with a stubbed `appConvergeEntry` run through the `runDevConverge` seam by {@link inThisThread}. */
function devInThisThread(input: DevInput, deps: OperationDeps) {
  const { appConvergeEntry: entry, ...rest } = deps;
  return devWithDeps(
    input,
    entry === undefined
      ? rest
      : { ...rest, runDevConverge: inThisThread(input.config.value, entry) },
  );
}

// A caller passing no credentials leaves the token to the environment.
const previousServiceToken = process.env['PRISMA_SERVICE_TOKEN'];
beforeAll(() => {
  process.env['PRISMA_SERVICE_TOKEN'] = 'test-service-token';
});
afterAll(() => {
  if (previousServiceToken === undefined) delete process.env['PRISMA_SERVICE_TOKEN'];
  else process.env['PRISMA_SERVICE_TOKEN'] = previousServiceToken;
});

/** Stands in for Alchemy's plan and apply: deploy tests never run the real Alchemy here. */
const applied: Converge = async () => APPLIED;

function recordingConverge(
  requests: ConvergeRequest[],
  outcome: ConvergeOutcome = APPLIED,
): Converge {
  return async (request) => {
    requests.push(request);
    return outcome;
  };
}

describe('deploy()', () => {
  test('a successful deploy converges the lowered app in this process: no stack file, no child', async () => {
    const app = makeAppDir('hello-ops');
    const requests: ConvergeRequest[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(recordingConverge(requests)),
          credentials: { workspaceId: 'ws_handler', client: {} },
        },
      ),
    );

    if (!result.ok) throw result.failure;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      stage: 'ci-7',
      cwd: app.dir,
      env: {},
    });
    expect(requests[0]?.stack.stackName).toBe('hello-ops');
    expect(fs.existsSync(path.join(app.dir, '.prisma-composer', 'alchemy.run.ts'))).toBe(false);
    expect(result.value.summary).toEqual({ app: 'hello-ops', nodes: [], findings: { unset: [] } });
  });

  describe('beforeAssemble', () => {
    const refusal = Object.assign(new Error('This folder is linked to another project.'), {
      code: 'PROJECT.LINK_MISMATCH' as const,
      why: 'The name leads elsewhere.',
      fix: 'Pass --name.',
    });

    interface CheckedDeploy {
      readonly name?: string;
      readonly fromSection?: boolean;
      readonly secrets?: Readonly<Record<string, string>>;
      readonly checkGraph?: ExtensionDescriptor['checkGraph'];
      readonly check: (name: string, log: string[]) => ReturnType<BeforeAssemble>;
    }

    /** Deploys an app named `stated`, logging the check, each assembler run, container call and converge in order. */
    async function deployChecked({
      name,
      fromSection = false,
      secrets = {},
      checkGraph,
      check,
    }: CheckedDeploy) {
      const app = makeAppDir('stated', Object.keys(secrets)[0]);
      const steps: string[] = [];
      const file = path.join(app.dir, 'prisma.config.ts');
      const reportPath = path.join(app.dir, 'run.json');
      const log: string[] = [];
      const containers = fakeContainerDescriptor();
      const base = fakeConfig();
      const [extension, ...others] = base.extensions;
      if (extension === undefined) throw new Error('fakeConfig declares an extension');
      let value: PrismaAppConfig = {
        ...base,
        config: [() => ({})],
        secrets: [() => secrets],
        extensions: [
          {
            ...extension,
            ...(checkGraph === undefined ? {} : { checkGraph }),
            container: {
              ...containers,
              ensure: async (input, credentials) => {
                log.push('container');
                return containers.ensure(input, credentials);
              },
            },
          },
          ...others,
        ],
      };
      if (fromSection) {
        fs.writeFileSync(
          file,
          "import app from './service.ts';\nexport default { deploy: { app } };\n",
        );
        value = { ...value, app: (await import(pathToFileURL(app.entryPath).href)).default };
      }
      const run = silently(() =>
        deployWithDeps(
          {
            config: { value, file },
            ...(fromSection ? {} : { entry: app.entryPath }),
            ...(name === undefined ? {} : { name }),
            cwd: app.dir,
            reportPath,
            onEvent: (event) => {
              if (event.kind === 'step-finished') steps.push(`${event.step.name} ${event.outcome}`);
            },
            beforeAssemble: (checked) => {
              log.push(`check ${checked.name}`);
              return check(checked.name, log);
            },
          },
          {
            runAssembler: async (node) => {
              log.push('assemble');
              return fakeAssembler(node);
            },
            appConvergeEntry: appConvergeEntry(async () => {
              log.push('converge');
              return APPLIED;
            }),
          },
        ),
      );
      const settled = await run.then(
        (result) => ({ result, thrown: undefined }),
        (thrown: unknown) => ({ result: undefined, thrown }),
      );
      return { ...settled, log, steps, report: JSON.parse(fs.readFileSync(reportPath, 'utf8')) };
    }

    const pass = async (_name: string, log: string[]) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push('check passed');
      return okVoid();
    };

    test.each([
      ['the name an entry app states', {}, 'stated'],
      ['the name an app in the section states', { fromSection: true }, 'stated'],
      ['the name given for the run', { name: 'given' }, 'given'],
    ])('is awaited once with %s, before the deploy assembles', async (_what, options, expected) => {
      const { result, log } = await deployChecked({ ...options, check: pass });

      expect(result?.ok).toBe(true);
      expect(log).toEqual([
        `check ${expected}`,
        'check passed',
        'assemble',
        'container',
        'converge',
      ]);
    });

    test.each<[string, () => ReturnType<BeforeAssemble>]>([
      ['returned', () => notOk(refusal)],
      [
        'thrown',
        () => {
          throw refusal;
        },
      ],
    ])(
      'a refusal %s fails the deploy with its error, in the run report too, and nothing is assembled or created',
      async (_how, check) => {
        const { result, log, steps, report } = await deployChecked({ check });

        if (result === undefined || result.ok) throw new Error('expected the deploy to be refused');
        expect(CliStructuredError.is(result.failure)).toBe(true);
        expect(result.failure).toMatchObject({
          code: 'PROJECT.LINK_MISMATCH',
          message: 'This folder is linked to another project.',
          why: 'The name leads elsewhere.',
          fix: 'Pass --name.',
        });
        expect(log).toEqual(['check stated']);
        expect(steps).toEqual(['prepare ok', 'record ok']);
        expect(report).toMatchObject({
          outcome: 'failed',
          failure: {
            code: 'PROJECT.LINK_MISMATCH',
            summary: 'This folder is linked to another project.',
            why: 'The name leads elsewhere.',
            nextActions: [{ kind: 'user-choice', label: 'Pass --name.' }],
          },
        });
      },
    );

    test('an app secret the refusal quotes is redacted everywhere, its next actions included', async () => {
      const secret = 'quoted-app-value-41';
      const { result, report } = await deployChecked({
        secrets: { WEBHOOK_SIG: secret },
        check: () => ({
          ok: false,
          failure: Object.assign(new Error(`Refused ${secret}.`), {
            code: 'PROJECT.LINK_MISMATCH' as const,
            why: `It is ${secret}.`,
            docsUrl: `https://acme.example/${secret}`,
            meta: { url: new URL(`https://acme.example/?key=${secret}`), nested: [{ secret }] },
            nextActions: [
              { kind: 'run-command' as const, label: `Use ${secret}`, command: `run ${secret}` },
            ],
          }),
        }),
      });

      const elsewhere = {
        docsUrl: 'https://acme.example/[redacted]',
        meta: { url: 'https://acme.example/?key=[redacted]', nested: [{ secret: '[redacted]' }] },
      };
      const nextActions = [
        { kind: 'run-command', label: 'Use [redacted]', command: 'run [redacted]' },
      ];
      if (result === undefined || result.ok) throw new Error('expected the deploy to be refused');
      expect(result.failure).toMatchObject({
        message: 'Refused [redacted].',
        why: 'It is [redacted].',
        ...elsewhere,
        nextActions,
      });
      expect(report.failure).toMatchObject({
        summary: 'Refused [redacted].',
        why: 'It is [redacted].',
        ...elsewhere,
        nextActions,
      });
    });

    test('meta that is not JSON is left out of the refusal', async () => {
      const meta: Record<string, unknown> = {};
      meta['self'] = meta;
      const { result } = await deployChecked({
        check: () => notOk(Object.assign(new Error('Refused.'), { code: 'A.B' as const, meta })),
      });

      if (result === undefined || result.ok) throw new Error('expected the deploy to be refused');
      expect(result.failure.code).toBe('A.B');
      expect(result.failure.meta).toBeUndefined();
    });

    test.each([
      ['nothing', undefined],
      ['false', false],
      ['a failure without ok', { failure: refusal }],
      ['ok: false without a failure', { ok: false }],
      ['ok: false with a text', { ok: false, failure: 'no' }],
      ['an error without a code', { ok: false, failure: new Error('no') }],
      [
        'an error whose code is not dotted upper case',
        { ok: false, failure: Object.assign(new Error('no'), { code: 'wrong-project' }) },
      ],
    ])(
      'an answer that is %s is a defect that names the check, and the deploy stops',
      async (_what, answer) => {
        const { thrown, log, report } = await deployChecked({ check: () => answer as never });

        expect(thrown).toMatchObject({ message: expect.stringContaining('beforeAssemble') });
        expect(log).toEqual(['check stated']);
        expect(report.failure.code).toBe('DEPLOY.UNEXPECTED');
      },
    );

    test('an app that fails the graph check is refused for that, and the check is not called', async () => {
      const { result, log } = await deployChecked({
        checkGraph: () => {
          throw new GraphCheckError('two nodes share a name');
        },
        check: pass,
      });

      expect(result?.ok === false && result.failure.code).toBe('COMPOSE.GRAPH_INVALID');
      expect(log).toEqual([]);
    });

    test('a throw is a defect: the deploy throws it and the run report says DEPLOY.UNEXPECTED', async () => {
      const { thrown, log, report } = await deployChecked({
        check: () => {
          throw new Error('the check broke');
        },
      });

      expect(thrown).toMatchObject({ message: 'the check broke' });
      expect(log).toEqual(['check stated']);
      expect(report.failure.code).toBe('DEPLOY.UNEXPECTED');
    });
  });

  test('a config holding the app deploys the root a native import of the config holds', async () => {
    const app = makeAppDir('from-config');
    fs.writeFileSync(
      path.join(app.dir, 'prisma.config.ts'),
      "import app from './service.ts';\nexport default { deploy: { app } };\n",
    );
    const handed = (await import(pathToFileURL(app.entryPath).href)).default;
    const requests: ConvergeRequest[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: {
            value: { ...fakeConfig(), app: handed },
            file: path.join(app.dir, 'prisma.config.ts'),
          },
          environment: 'ci-7',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(recordingConverge(requests)),
          credentials: { workspaceId: 'ws_handler', client: {} },
        },
      ),
    );

    if (!result.ok) throw result.failure;
    expect(requests[0]?.stack.stackName).toBe('from-config');
  });

  test('a section handed in whose root is named differently from the one the config holds is refused, and nothing converges', async () => {
    const app = makeAppDir('from-config');
    fs.writeFileSync(
      path.join(app.dir, 'prisma.config.ts'),
      "import app from './service.ts';\nexport default { deploy: { app } };\n",
    );
    const handed = (await import(pathToFileURL(makeAppDir('handed').entryPath).href)).default;
    const requests: ConvergeRequest[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: {
            value: { ...fakeConfig(), app: handed },
            file: path.join(app.dir, 'prisma.config.ts'),
          },
          environment: 'ci-7',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(recordingConverge(requests)),
          credentials: { workspaceId: 'ws_handler', client: {} },
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('CONFIG.APP_MISMATCH');
    expect(requests).toEqual([]);
  });

  test('an entry built with module() deploys as an appRoot() entry does', async () => {
    const app = makeAppDir('hello-module', undefined, 'module');
    const requests: ConvergeRequest[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(recordingConverge(requests)),
          credentials: { workspaceId: 'ws_handler', client: {} },
        },
      ),
    );

    if (!result.ok) throw result.failure;
    expect(requests).toHaveLength(1);
    expect(requests[0]?.stage).toBe('ci-7');
    expect(requests[0]?.stack.stackName).toBe('hello-module');
  });

  test("the config's entry resolves against the config file's directory, not cwd", async () => {
    const app = makeAppDir('hello-ops');
    const elsewhere = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'composer-elsewhere-')),
    );
    tmpDirs.push(elsewhere);
    let ran = false;

    const result = await silently(() =>
      deployWithDeps(
        {
          config: {
            value: { ...fakeConfig(), entry: './service.ts' },
            file: path.join(app.dir, 'prisma.config.ts'),
          },
          environment: 'ci-7',
          cwd: elsewhere,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            ran = true;
            return APPLIED;
          }),
        },
      ),
    );

    if (!result.ok) throw result.failure;
    expect(ran).toBe(true);
  });

  test('an entry that cannot be loaded names where its path came from', async () => {
    const app = makeAppDir('hello-ops');
    const configFile = path.join(app.dir, 'prisma.config.ts');
    const deployFrom = (input: { entry?: string; configEntry?: string }) =>
      silently(() =>
        deployWithDeps(
          {
            config: {
              value: {
                ...fakeConfig(),
                ...(input.configEntry === undefined ? {} : { entry: input.configEntry }),
              },
              file: configFile,
            },
            ...(input.entry === undefined ? {} : { entry: input.entry }),
            cwd: app.dir,
          },
          { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
        ),
      );

    const fromConfig = await deployFrom({ configEntry: './missing.ts' });
    if (fromConfig.ok) throw new Error('expected a failure');
    expect(fromConfig.failure).toMatchObject({
      code: 'COMPOSE.ENTRY_UNLOADABLE',
      fix: `Check \`entry: "./missing.ts"\` in ${configFile}. It is relative to that file's directory.`,
      where: { path: path.join(app.dir, 'missing.ts') },
    });

    const fromOverride = await deployFrom({ entry: 'gone.ts', configEntry: './service.ts' });
    if (fromOverride.ok) throw new Error('expected a failure');
    expect(fromOverride.failure).toMatchObject({
      code: 'COMPOSE.ENTRY_UNLOADABLE',
      fix:
        'Check the `--entry` path (the `entry` input when calling @prisma/composer/control) "gone.ts". ' +
        `It is relative to the current directory, ${app.dir}.`,
      where: { path: path.join(app.dir, 'gone.ts') },
    });
  });

  test('without an entry in the config or the input, deploy fails with CONFIG.ENTRY_MISSING before any work', async () => {
    const app = makeAppDir('hello-ops');
    let ran = false;

    const result = await silently(() =>
      deployWithDeps(
        { config: composerConfig(fakeConfig()), cwd: app.dir },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            ran = true;
            return APPLIED;
          }),
        },
      ),
    );

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure).toMatchObject({
      code: 'CONFIG.ENTRY_MISSING',
      fix: "Set `app: appRoot(...)` or `entry: './module.ts'` in the `deploy` section of prisma.config.ts, or pass `--entry <path>` (the `entry` input when calling @prisma/composer/control).",
    });
    expect(ran).toBe(false);
  });

  test('without an environment, deploy targets production and runs Alchemy under that name when the container pins no stage', async () => {
    const app = makeAppDir();
    const containerCalls: ContainerCall[] = [];
    const requests: ConvergeRequest[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig({}, { calls: containerCalls })),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(recordingConverge(requests)),
        },
      ),
    );

    expect(result.ok).toBe(true);
    expect(containerCalls[0]).toEqual({
      op: 'ensure',
      input: { appName: 'fixture-app', environment: 'production' },
    });
    expect(requests[0]?.stage).toBe('production');
  });

  test('an invalid environment name is an invalid-input failure, before any container call', async () => {
    const app = makeAppDir();
    const containerCalls: ContainerCall[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig({}, { calls: containerCalls })),
          entry: app.entryPath,
          environment: 'bad..ref',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEPLOY.ENVIRONMENT_INVALID');
    expect(result.failure.message).toContain('Invalid --environment');
    expect(containerCalls).toEqual([]);
  });

  test('a --name that cannot be an app name fails before anything is assembled or any container call', async () => {
    const app = makeAppDir();
    const containerCalls: ContainerCall[] = [];
    let assembled = false;
    let convergeRan = false;

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig({}, { calls: containerCalls })),
          entry: app.entryPath,
          name: 'acme.shop',
          cwd: app.dir,
        },
        {
          runAssembler: async (node) => {
            assembled = true;
            return fakeAssembler(node);
          },
          appConvergeEntry: appConvergeEntry(async () => {
            convergeRan = true;
            return APPLIED;
          }),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.message).toContain('The app name "acme.shop" is not valid.');
    expect(assembled).toBe(false);
    expect(convergeRan).toBe(false);
    expect(containerCalls).toEqual([]);
  });

  describe('a config the CLI would refuse is refused before any container call', () => {
    async function deployWith(
      app: { dir: string; entryPath: string },
      config: ComposerConfigSource,
    ) {
      let convergeRan = false;
      const result = await silently(() =>
        deployWithDeps(
          { config, entry: app.entryPath, cwd: app.dir },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(async () => {
              convergeRan = true;
              return APPLIED;
            }),
          },
        ),
      );
      if (result.ok) throw new Error('expected a failure');
      return { failure: result.failure, convergeRan };
    }

    test('the whole prisma.config.ts export in place of its deploy property', async () => {
      const app = makeAppDir();
      const containerCalls: ContainerCall[] = [];
      const wholeExport = { $prismaConfig: 1, deploy: fakeConfig({}, { calls: containerCalls }) };

      const { failure, convergeRan } = await deployWith(app, {
        value: wholeExport as unknown as PrismaAppConfig,
        file: 'prisma.config.ts',
      });

      expect(failure).toMatchObject({
        code: 'CONFIG.FIELD_UNKNOWN',
        fix: 'Pass the `deploy` property of the prisma.config.ts export, not the whole export. The section takes only `app`, `entry`, `extensions`, `state`, `config` and `secrets`.',
        where: { path: path.join(app.dir, 'prisma.config.ts') },
      });
      expect(containerCalls).toEqual([]);
      expect(convergeRan).toBe(false);
    });

    test('an old prisma-composer.config.ts beside config.file', async () => {
      const app = makeAppDir();
      const containerCalls: ContainerCall[] = [];
      fs.writeFileSync(path.join(app.dir, 'prisma-composer.config.ts'), 'export default {};\n');

      const { failure, convergeRan } = await deployWith(
        app,
        composerConfig(fakeConfig({}, { calls: containerCalls })),
      );

      expect(failure).toMatchObject({
        code: 'CONFIG.FILE_RETIRED',
        message: `${path.join(app.dir, 'prisma-composer.config.ts')} is no longer read.`,
      });
      expect(containerCalls).toEqual([]);
      expect(convergeRan).toBe(false);
    });

    test('every finding, in the order the CLI reports them', async () => {
      const app = makeAppDir();
      fs.writeFileSync(path.join(app.dir, 'prisma-composer.config.ts'), 'export default {};\n');

      const { failure } = await deployWith(app, {
        value: { extensions: [] } as unknown as PrismaAppConfig,
        file: 'prisma.config.ts',
      });

      expect(failure.code).toBe('CONFIG.FILE_RETIRED');
      expect(failure.meta).toMatchObject({
        findings: [{ code: 'CONFIG.FILE_RETIRED' }, { code: 'CONFIG.FIELD_INVALID' }],
      });
    });

    test('a symlinked config.file is checked beside the file it links to', async () => {
      const app = makeAppDir();
      const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-real-config-')));
      tmpDirs.push(real);
      fs.writeFileSync(path.join(real, 'prisma.config.ts'), 'export default {};\n');
      fs.writeFileSync(path.join(real, 'prisma-composer.config.ts'), 'export default {};\n');
      fs.symlinkSync(path.join(real, 'prisma.config.ts'), path.join(app.dir, 'linked.config.ts'));

      const { failure } = await deployWith(app, {
        value: fakeConfig(),
        file: 'linked.config.ts',
      });

      expect(failure).toMatchObject({
        code: 'CONFIG.FILE_RETIRED',
        where: { path: path.join(real, 'prisma-composer.config.ts') },
      });
    });

    test('a config.file that does not exist', async () => {
      const app = makeAppDir();
      const containerCalls: ContainerCall[] = [];

      const { failure } = await deployWith(app, {
        value: fakeConfig({}, { calls: containerCalls }),
        file: 'missing.config.ts',
      });

      expect(failure).toMatchObject({
        code: 'CONFIG.FILE_MISSING',
        message: `${path.join(app.dir, 'missing.config.ts')} does not exist.`,
      });
      expect(containerCalls).toEqual([]);
    });
  });

  test('an extension-preflight throw is a pipeline failure — alchemy never runs', async () => {
    const app = makeAppDir('hello-preflight-fail');
    let convergeRan = false;

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(
            fakeConfig({
              preflight: async () => {
                throw new Error('SECRET_X is not provisioned');
              },
            }),
          ),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            convergeRan = true;
            return APPLIED;
          }),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEPLOY.PREFLIGHT_FAILED');
    expect(result.failure.message).toContain('SECRET_X is not provisioned');
    expect(convergeRan).toBe(false);
  });

  test("a failed converge is DEPLOY.ENGINE_FAILED carrying Alchemy's cause, with Composer's advice in place of the Alchemy CLI's", async () => {
    const app = makeAppDir();

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => ({
            kind: 'failed',
            reasons: [
              {
                tag: 'PrismaApiError',
                message:
                  'the bucket is held by another app. Re-run with `--adopt` (or wrap the effect in `adopt(true)`) to take it over.',
              },
            ],
          })),
        },
      ),
    );

    if (result.ok) throw new Error('expected a failure');
    const cause =
      'PrismaApiError: the bucket is held by another app. Something other than this app holds it. Remove that resource, then deploy again.';
    expect(result.failure.code).toBe('DEPLOY.ENGINE_FAILED');
    expect(result.failure.message).toBe(`Alchemy could not deploy the app.\n${cause}`);
    expect(result.failure.meta?.['engineCause']).toBe(cause);
  });

  test("a structured converge failure reaches the deploy error, the report file and the build report whole and redacted, and only the build's copy is shortened, from the middle of its why", async () => {
    const app = makeAppDir();
    const secret = 'secret-named-SENTINEL-1b2c';
    const reportPath = path.join(app.dir, 'run.json');
    const outcomes: RunOutcome[] = [];
    const why = `The ref prod declares change: migrate. ${'w'.repeat(6000)} END-OF-WHY`;
    const reason = {
      tag: 'Error',
      message: `shop.db: Composer ran prisma db migrate --to prod on ${secret}.`,
      cause: {
        tag: 'MIGRATION.POLICY_MISMATCH',
        message: 'The policies differ.',
        code: 'MIGRATION.POLICY_MISMATCH',
        summary: 'The policies differ.',
        why: `${why} ${secret}`,
        nextActions: [
          {
            kind: 'run-command' as const,
            label: 'Apply them',
            command: `prisma db migrate --to prod --db ${secret}`,
          },
        ],
        docsUrl: 'https://docs.example/MIGRATION.POLICY_MISMATCH',
      },
    };

    const result = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          reportPath,
          config: {
            value: {
              ...fakeConfig({
                reporter: {
                  begin: async () => ({
                    childEnv: () => ({}),
                    attach: async () => {},
                    finish: async (outcome) => {
                      outcomes.push(outcome);
                    },
                  }),
                },
              }),
              config: [() => ({ STRIPE_KEY: secret })],
              secrets: [dotenv()],
            },
            file: path.join(app.dir, 'prisma.config.ts'),
          },
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => ({ kind: 'failed', reasons: [reason] })),
        },
      ),
    );

    if (result.ok) throw new Error('expected a failure');
    const expectedText = [
      'shop.db: Composer ran prisma db migrate --to prod on [redacted].',
      '  [MIGRATION.POLICY_MISMATCH] The policies differ.',
      `    why: ${why} [redacted]`,
      '  → Apply them: prisma db migrate --to prod --db [redacted]',
      '    docs: https://docs.example/MIGRATION.POLICY_MISMATCH',
    ].join('\n');
    expect(result.failure.message).toBe(`Alchemy could not deploy the app.\n${expectedText}`);
    expect(result.failure.meta?.['engineCause']).toBe(expectedText);
    expect(result.failure.meta?.['reasons']).toEqual([
      {
        tag: 'Error',
        message: 'shop.db: Composer ran prisma db migrate --to prod on [redacted].',
        cause: {
          ...reason.cause,
          why: `${why} [redacted]`,
          nextActions: [
            {
              kind: 'run-command',
              label: 'Apply them',
              command: 'prisma db migrate --to prod --db [redacted]',
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(result.failure)).not.toContain(secret);

    const report = fs.readFileSync(reportPath, 'utf8');
    expect(report).not.toContain(secret);
    expect(JSON.parse(report).failure).toEqual({
      code: 'DEPLOY.ENGINE_FAILED',
      severity: 'error',
      summary: result.failure.message,
      nextActions: [],
      meta: {
        engineCause: result.failure.meta?.['engineCause'],
        reasons: result.failure.meta?.['reasons'],
      },
      docsUrl: 'https://www.prisma.io/docs/cli/error-reference/DEPLOY.ENGINE_FAILED',
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.errorMessage).toBe(result.failure.message);
    const shortened = outcomes[0]?.errorMessageWithin(5000) ?? '';
    expect(shortened.length).toBe(5000);
    expect(shortened).toContain('    why: The ref prod declares change: migrate.');
    expect(shortened).toContain('…');
    expect(shortened).toContain('END-OF-WHY [redacted]');
    expect(
      shortened.endsWith(
        '  → Apply them: prisma db migrate --to prod --db [redacted]\n    docs: https://docs.example/MIGRATION.POLICY_MISMATCH',
      ),
    ).toBe(true);
  });

  test('an engine failure cause never carries a known secret read from a dotenv file, and keeps a dotenv value no secret source names', async () => {
    const app = makeAppDir('fixture-app', 'WEBHOOK_SIG');
    const onlyInDotenvFile = 'dotenv-only-SENTINEL-4f1c';
    const inBothPools = 'shared-name-SENTINEL-77ab';
    const namedSecretConfigValue = 'secret-named-SENTINEL-90cd';
    fs.writeFileSync(
      path.join(app.dir, '.env.ci-7.local'),
      `SIGNING_SALT=${onlyInDotenvFile}\nWEBHOOK_SIG=${inBothPools}\n`,
    );

    const result = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          config: {
            value: {
              ...fakeConfig(),
              config: [() => ({ WEBHOOK_SIG: inBothPools, STRIPE_KEY: namedSecretConfigValue })],
              secrets: [dotenv()],
            },
            file: path.join(app.dir, 'prisma.config.ts'),
          },
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => ({
            kind: 'failed',
            reasons: [
              {
                tag: 'Error',
                message: `error: rejected ${onlyInDotenvFile}, ${inBothPools} and ${namedSecretConfigValue}`,
              },
            ],
          })),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.meta?.['engineCause']).toBe(
      `error: rejected ${onlyInDotenvFile}, [redacted] and [redacted]`,
    );
    expect(JSON.stringify(result.failure)).not.toContain(inBothPools);
    expect(JSON.stringify(result.failure)).not.toContain(namedSecretConfigValue);
  });

  test('an interrupted converge is DEPLOY.INTERRUPTED, and the apply step closes as failed', async () => {
    const app = makeAppDir();
    const events: DeployEvent[] = [];
    const controller = new AbortController();
    const requests: ConvergeRequest[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          config: composerConfig(fakeConfig()),
          onEvent: (event) => events.push(event),
          signal: controller.signal,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(recordingConverge(requests, { kind: 'interrupted' })),
        },
      ),
    );

    if (result.ok) throw new Error('expected a failure');
    expect(requests[0]?.signal).toBe(controller.signal);
    expect(result.failure.code).toBe('DEPLOY.INTERRUPTED');
    expect(result.failure.meta?.['engineCause']).toBeUndefined();
    expect(events.map(stepLine)).toContain('finished apply failed');
  });

  test('an executor that cannot load is a structured failure carrying the import error — the host stays alive', () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-cli-ops-executor-')),
    );
    tmpDirs.push(dir);

    // In a broken tree the executor's own import of alchemy throws. The repo's
    // tree is healthy, so a fresh bun process reproduces that throw with a
    // plugin that fails the executor's load; deploy() must return a structured
    // failure — silent stdio, exit 0.
    const operationsPath = fileURLToPath(new URL('../deploy.ts', import.meta.url));
    const breakerPath = path.join(dir, 'break-executor.ts');
    fs.writeFileSync(
      breakerPath,
      'Bun.plugin({\n' +
        "  name: 'break-executor',\n" +
        '  setup(build) {\n' +
        '    build.onLoad({ filter: /execute-deploy-destroy\\.ts$/ }, () => {\n' +
        "      throw new Error('Schedule.either is not a function');\n" +
        '    });\n' +
        '  },\n' +
        '});\n',
    );
    // A Result is in-process only (frozen, getter-backed — not
    // JSON-serializable), so the probe serializes the failure's envelope plus
    // a {name, message} projection of its cause.
    const probePath = path.join(dir, 'probe.ts');
    const resultPath = path.join(dir, 'result.json');
    fs.writeFileSync(
      probePath,
      `import { deploy } from ${JSON.stringify(operationsPath)};\n` +
        `const result = await deploy({ entry: 'service.ts', cwd: ${JSON.stringify(dir)}, reportPath: 'run.json', config: { value: { extensions: [], state: { extension: 'x', create: () => undefined } }, file: 'prisma.config.ts' } });\n` +
        "if (result.ok) throw new Error('expected a failure');\n" +
        'const cause = result.failure.cause;\n' +
        'await Bun.write(\n' +
        `  ${JSON.stringify(resultPath)},\n` +
        '  JSON.stringify({\n' +
        '    envelope: result.failure.toEnvelope(),\n' +
        '    cause: cause instanceof Error ? { name: cause.name, message: cause.message } : cause,\n' +
        '  }),\n' +
        ');\n',
    );

    const probe = spawnSync(process.execPath, ['--preload', breakerPath, probePath], {
      cwd: dir,
      encoding: 'utf-8',
    });
    expect(probe.error).toBeUndefined();
    expect(probe.stdout).toBe('');
    expect(probe.stderr).toBe('');
    expect(probe.status).toBe(0);

    const result = JSON.parse(fs.readFileSync(resultPath, 'utf-8')) as {
      envelope: { code: string; summary: string };
      cause: { name: string; message: string };
    };
    expect(result.envelope.code).toBe('DEPS.EXECUTOR_UNLOADABLE');
    expect(result.envelope.summary).toBe(
      'Could not load the deploy executor: Schedule.either is not a function',
    );
    expect(result.cause).toEqual({
      name: 'Error',
      message: 'Schedule.either is not a function',
    });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf-8'))).toMatchObject({
      version: RUN_REPORT_VERSION,
      outcome: 'failed',
      failure: { code: 'DEPS.EXECUTOR_UNLOADABLE' },
    });
  });

  test('an executor that cannot load, with a run report that cannot be written either, carries the report failure beside its own', () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-cli-ops-executor-report-')),
    );
    tmpDirs.push(dir);
    // A file where the report's directory should be, so the report cannot be written.
    fs.writeFileSync(path.join(dir, 'blocked'), '');
    const operationsPath = fileURLToPath(new URL('../deploy.ts', import.meta.url));
    const breakerPath = path.join(dir, 'break-executor.ts');
    fs.writeFileSync(
      breakerPath,
      'Bun.plugin({\n' +
        "  name: 'break-executor',\n" +
        '  setup(build) {\n' +
        '    build.onLoad({ filter: /execute-deploy-destroy\\.ts$/ }, () => {\n' +
        "      throw new Error('Schedule.either is not a function');\n" +
        '    });\n' +
        '  },\n' +
        '});\n',
    );
    const probePath = path.join(dir, 'probe.ts');
    const resultPath = path.join(dir, 'result.json');
    fs.writeFileSync(
      probePath,
      `import { deploy } from ${JSON.stringify(operationsPath)};\n` +
        `const result = await deploy({ entry: 'service.ts', cwd: ${JSON.stringify(dir)}, reportPath: 'blocked/run.json', config: { value: { extensions: [], state: { extension: 'x', create: () => undefined } }, file: 'prisma.config.ts' } });\n` +
        "if (result.ok) throw new Error('expected a failure');\n" +
        'await Bun.write(\n' +
        `  ${JSON.stringify(resultPath)},\n` +
        '  JSON.stringify({\n' +
        '    code: result.failure.code,\n' +
        '    reportFailure: result.failure.reportFailure?.toEnvelope(),\n' +
        '  }),\n' +
        ');\n',
    );

    const probe = spawnSync(process.execPath, ['--preload', breakerPath, probePath], {
      cwd: dir,
      encoding: 'utf-8',
    });
    expect(probe.stderr).toBe('');
    expect(probe.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(resultPath, 'utf-8'))).toMatchObject({
      code: 'DEPS.EXECUTOR_UNLOADABLE',
      reportFailure: {
        code: 'DEPLOY.REPORT_UNWRITABLE',
        meta: { path: path.join(dir, 'blocked', 'run.json') },
      },
    });
  });
});

/** Each event as `kind name[:address] outcome`, for asserting order without timings. */
function stepLine(event: DeployEvent | DestroyEvent): string {
  if (event.kind === 'message') return `message ${event.text}`;
  if (event.kind === 'no-local-deploy-state') return 'no local deploy state';
  if (event.kind === 'preflight-findings') {
    return `findings ${event.findings.unset.map((variable) => variable.name).join(', ')}`;
  }
  const name =
    event.step.name === 'assemble-service'
      ? `assemble-service:${event.step.address}`
      : event.step.name === 'apply-resource'
        ? `apply-resource:${event.step.resourceId}`
        : event.step.name;
  return event.kind === 'step-started' ? `started ${name}` : `finished ${name} ${event.outcome}`;
}

describe('deploy() credentials, the app converge entry and redaction', () => {
  const deployWith = (
    app: { dir: string; entryPath: string },
    deps: Parameters<typeof deployWithDeps>[1],
    config: PrismaAppConfig = fakeConfig(),
    onEvent?: (event: DeployEvent) => void,
  ) =>
    silently(() =>
      deployWithDeps(
        {
          config: composerConfig(config),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          ...(onEvent === undefined ? {} : { onEvent }),
        },
        { runAssembler: fakeAssembler, ...deps },
      ),
    );

  test("the caller's credentials reach the lowering as a value, and no credential enters the converge's environment", async () => {
    const app = makeAppDir();
    const containerCalls: ContainerCall[] = [];
    const requests: ConvergeRequest[] = [];
    const lowered: LowerOptions[] = [];
    const credentials = { workspaceId: 'ws_1', client: {} };

    const result = await deployWith(
      app,
      {
        appConvergeEntry: {
          ...appConvergeEntry(recordingConverge(requests)),
          lower: (root, config, opts) => {
            lowered.push(opts);
            return lower(root, config, opts);
          },
        },
        credentials,
      },
      fakeConfig({}, { calls: containerCalls }),
    );

    if (!result.ok) throw result.failure;
    expect(containerCalls.map((call) => call.op)).toEqual(['ensure']);
    expect(lowered[0]?.credentials).toBe(credentials);
    expect(requests[0]?.env).toEqual({});
  });

  test('deploy passes the containers, preflight payloads and node addresses it resolved to lower(), so lower() never reads them from the environment', async () => {
    const app = makeAppDir();
    const lowered: LowerOptions[] = [];
    let graph: Graph | undefined;

    const result = await deployWith(
      app,
      {
        appConvergeEntry: {
          localTargetProviders,
          devState,
          lower: (root, config, opts) => {
            lowered.push(opts);
            return lower(root, config, opts);
          },
          converge: applied,
        },
      },
      fakeConfig({
        preflight: async (input) => {
          graph = input.graph;
          return 'payload';
        },
      }),
    );

    if (!result.ok) throw result.failure;
    if (graph === undefined) throw new Error('the preflight did not run');
    expect(lowered[0]?.containers?.get('fixture-extension')).toBeDefined();
    expect([...(lowered[0]?.preflightPayloads ?? [])]).toEqual([['fixture-extension', 'payload']]);
    expect(lowered[0]?.preparedNodeAddresses).toEqual(nodeAddresses(graph));
  });

  test('a structured error that lower() throws keeps its code', async () => {
    const app = makeAppDir();

    const result = await deployWith(app, {
      appConvergeEntry: {
        localTargetProviders,
        devState,
        lower: () => {
          throw new CliStructuredError('DEPLOY.MANAGEMENT_API_URL_CONFLICT', 'two hosts');
        },
        converge: applied,
      },
    });

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure.code).toBe('DEPLOY.MANAGEMENT_API_URL_CONFLICT');
    expect(result.failure.message).toBe('two hosts');
  });

  test('what Alchemy writes to the terminal itself becomes one redacted message per line, even when a secret is split across writes, and the operation prints nothing', async () => {
    const app = makeAppDir();
    const token = 'tok-terminal-secret-91';
    const redaction = new SecretRedaction({});
    redaction.addCredentialLookingValues([token]);
    const events: DeployEvent[] = [];
    const stderr = spyOn(process.stderr, 'write');
    const stdout = spyOn(process.stdout, 'write');
    try {
      const result = await deployWith(
        app,
        {
          appConvergeEntry: appConvergeEntry(async (request) => {
            request.output?.(`first ${token.slice(0, 8)}`);
            request.output?.(`${token.slice(8)} done\nsecond`);
            request.output?.(' line\nno line break');
            return APPLIED;
          }),
          redaction,
        },
        fakeConfig(),
        (event) => events.push(event),
      );
      if (!result.ok) throw result.failure;
      expect(stderr).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
    const messages = events.flatMap((event) => (event.kind === 'message' ? [event.text] : []));
    expect(messages).toEqual(['first [redacted] done', 'second line', 'no line break']);
  });

  test('the last line of terminal text is sent when the converge fails', async () => {
    const app = makeAppDir();
    const events: DeployEvent[] = [];

    const result = await deployWith(
      app,
      {
        appConvergeEntry: appConvergeEntry(async (request) => {
          request.output?.('half a line');
          throw new Error('engine gone');
        }),
      },
      fakeConfig(),
      (event) => events.push(event),
    );

    expect(result.ok).toBe(false);
    expect(events).toContainEqual({ kind: 'message', severity: 'info', text: 'half a line' });
  });

  test('an app with no installed @prisma/composer fails with DEPS.CONVERGE_UNRESOLVABLE before any container is ensured', async () => {
    const app = makeAppDir();
    const containerCalls: ContainerCall[] = [];

    const result = await deployWith(app, {}, fakeConfig({}, { calls: containerCalls }));

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure.code).toBe('DEPS.CONVERGE_UNRESOLVABLE');
    expect(containerCalls).toEqual([]);
  });

  test("the app's install is found beside its prisma.config.ts, not in cwd", async () => {
    const app = makeAppDir();
    const configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-config-')));
    tmpDirs.push(configDir);
    fs.writeFileSync(path.join(configDir, 'package.json'), JSON.stringify({ name: 'app' }));
    fs.writeFileSync(path.join(configDir, 'prisma.config.ts'), 'export default {};\n');
    const pkg = path.join(configDir, 'node_modules', '@prisma', 'composer');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: '@prisma/composer',
        version: HOST_COMPOSER_VERSION,
        type: 'module',
        exports: {
          './internal/converge': './converge.mjs',
          './internal/converge-contract': './contract.mjs',
          './package.json': './package.json',
        },
      }),
    );
    fs.writeFileSync(
      path.join(pkg, 'contract.mjs'),
      `export const CONVERGE_CONTRACT = ${String(CONVERGE_CONTRACT)};`,
    );
    fs.writeFileSync(
      path.join(pkg, 'converge.mjs'),
      "let report; export const lower = (_root, _config, options) => { report = options.report; return {}; }; export const convergeInProcess = async (request) => { report?.({ app: 'beside', nodes: [], findings: { unset: [] } }); return { kind: 'applied', cwd: request.cwd }; }; export const localTargetProviders = () => ({}); export const devState = () => ({});",
    );

    const result = await silently(() =>
      deployWithDeps(
        {
          config: { value: fakeConfig(), file: path.join(configDir, 'prisma.config.ts') },
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
        },
        { runAssembler: fakeAssembler },
      ),
    );

    if (!result.ok) throw result.failure;
  });

  test('a converge that rejects instead of returning an outcome is DEPLOY.ENGINE_FAILED', async () => {
    const app = makeAppDir();

    const result = await deployWith(app, {
      appConvergeEntry: appConvergeEntry(async () => {
        throw new TypeError('outcome.reasons is not iterable');
      }),
    });

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure.code).toBe('DEPLOY.ENGINE_FAILED');
    expect(result.failure.message).toContain('outcome.reasons is not iterable');
  });

  test('the token never reaches a message event, the engine failure, or a stack-building error', async () => {
    const app = makeAppDir();
    const token = ['tok', 'SENTINEL', 'abcdef123456'].join('-');
    const events: DeployEvent[] = [];
    const credentials = { workspaceId: 'ws_1', client: {} };
    // A service token reaches deploy only through the environment the user set.
    const saved = process.env['PRISMA_SERVICE_TOKEN'];
    process.env['PRISMA_SERVICE_TOKEN'] = token;
    try {
      const failed = await deployWith(
        app,
        {
          credentials,
          appConvergeEntry: appConvergeEntry(async (request) => {
            request.onEvent?.({ kind: 'log', severity: 'warn', text: `retrying with ${token}` });
            request.onEvent?.({
              kind: 'resource',
              fqn: 'app',
              resourceType: 'Prisma.Deployment',
              status: 'fail',
              phase: 'failed',
              message: `401 for Bearer ${token}`,
            });
            return {
              kind: 'failed',
              reasons: [{ tag: 'PrismaApiError', message: `bad ${token}` }],
            };
          }),
        },
        fakeConfig(),
        (event) => events.push(event),
      );
      const stateBroken = fakeConfig();
      const stackError = await deployWith(
        app,
        {
          credentials,
          appConvergeEntry: {
            ...appConvergeEntry(applied),
            lower: () => {
              throw new Error(`state store refused ${token}`);
            },
          },
        },
        stateBroken,
      );

      expect(JSON.stringify(events)).not.toContain('SENTINEL');
      expect(events.filter((event) => event.kind === 'message')).toHaveLength(2);
      if (failed.ok || stackError.ok) throw new Error('expected failures');
      expect(JSON.stringify(failed.failure)).not.toContain('SENTINEL');
      expect(stackError.failure.code).toBe('DEPLOY.ENGINE_FAILED');
      expect(stackError.failure.message).toBe('state store refused [redacted]');
    } finally {
      process.env['PRISMA_SERVICE_TOKEN'] = saved;
    }
  });

  test('a refused converge is DEPLOY.CONVERGE_RUNNING or DEPLOY.WORKER_THREAD', async () => {
    const app = makeAppDir();
    const refused = (reason: 'already-running' | 'worker-thread') =>
      deployWith(app, {
        appConvergeEntry: appConvergeEntry(async () => ({ kind: 'refused', reason })),
      });

    const running = await refused('already-running');
    const worker = await refused('worker-thread');

    if (running.ok || worker.ok) throw new Error('expected failures');
    expect(running.failure.code).toBe('DEPLOY.CONVERGE_RUNNING');
    expect(running.failure.message).toBe(
      'Another deploy, destroy or `prisma dev` converge is already running in this process.',
    );
    expect(worker.failure.code).toBe('DEPLOY.WORKER_THREAD');
  });
});

const EMAIL_API_KEY_UNSET: UnsetPlatformVariable = {
  name: 'EMAIL_API_KEY',
  readers: [{ kind: 'field', service: 'shop.email', path: 'apiKey' }],
  commands: [
    "prisma project variable add 'EMAIL_API_KEY=<value>' --project 'proj_1' --group production",
  ],
};

describe('deploy() step events', () => {
  test('a successful deploy reports every step in order, each with a duration and its data', async () => {
    const app = makeAppDir('hello-steps');
    const events: DeployEvent[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(
            fakeConfig({
              preflight: async (input) => {
                input.report?.({ checked: 3, unset: [EMAIL_API_KEY_UNSET] });
                return undefined;
              },
            }),
          ),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          onEvent: (event) => events.push(event),
        },
        {
          runAssembler: async (node, _address, _cwd, report) => {
            report?.({ strategy: 'traced', filesTraced: 975 });
            report?.({ bytes: 4096 });
            return fakeAssembler(node);
          },
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(result.ok).toBe(true);
    expect(events.map(stepLine)).toEqual([
      'started prepare',
      'finished prepare ok',
      'started assemble',
      'started assemble-service:hello-steps.app',
      'finished assemble-service:hello-steps.app ok',
      'finished assemble ok',
      'started connect',
      'finished connect ok',
      'started preflight',
      'finished preflight ok',
      'findings EMAIL_API_KEY',
      'started apply',
      'finished apply ok',
      'started record',
      'finished record ok',
    ]);
    for (const event of events) {
      if (event.kind === 'step-finished') expect(event.durationMs).toBeGreaterThanOrEqual(0);
    }
    const finished = (name: string) =>
      events.find((event) => event.kind === 'step-finished' && event.step.name === name);
    expect(finished('assemble-service')).toMatchObject({
      data: { strategy: 'traced', filesTraced: 975, bytes: 4096 },
    });
    expect(finished('preflight')).toMatchObject({ data: { checked: 3, unset: 1 } });
    expect(events).toContainEqual({
      kind: 'preflight-findings',
      findings: { unset: [EMAIL_API_KEY_UNSET] },
    });
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("Alchemy's progress becomes one step per resource inside apply, and its log lines become messages", async () => {
    const app = makeAppDir('hello-resources');
    const events: DeployEvent[] = [];
    const resource = (status: string, phase: 'pending' | 'running' | 'done' | 'failed') =>
      ({
        kind: 'resource',
        fqn: 'hello-resources.app',
        resourceType: 'Prisma.Deployment',
        status,
        phase,
      }) as const;

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          onEvent: (event) => events.push(event),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async (request) => {
            request.onEvent?.(resource('pending', 'pending'));
            request.onEvent?.(resource('creating', 'running'));
            request.onEvent?.({ kind: 'log', severity: 'info', text: 'uploading 3 files' });
            request.onEvent?.(resource('created', 'done'));
            return APPLIED;
          }),
        },
      ),
    );

    expect(result.ok).toBe(true);
    const applyEvents = events.slice(
      events.findIndex((event) => event.kind === 'step-started' && event.step.name === 'apply'),
    );
    expect(applyEvents.map(stepLine).slice(0, 5)).toEqual([
      'started apply',
      'started apply-resource:hello-resources.app',
      'message uploading 3 files',
      'finished apply-resource:hello-resources.app ok',
      'finished apply ok',
    ]);
    expect(applyEvents[1]).toMatchObject({
      step: { resourceId: 'hello-resources.app', status: 'creating' },
    });
    expect(applyEvents[3]).toMatchObject({ step: { status: 'created' } });
  });

  test('a resource Alchemy failed closes its step as failed and reports the reason', async () => {
    const app = makeAppDir('hello-resource-fail');
    const events: DeployEvent[] = [];

    await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          onEvent: (event) => events.push(event),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async (request) => {
            request.onEvent?.({
              kind: 'resource',
              fqn: 'site',
              resourceType: 'Prisma.CustomDomain',
              status: 'fail',
              phase: 'failed',
              message: 'domain-ownership-required',
            });
            return {
              kind: 'failed',
              reasons: [{ tag: 'PrismaApiError', message: 'domain-ownership-required' }],
            };
          }),
        },
      ),
    );

    expect(events.map(stepLine)).toContain('finished apply-resource:site failed');
    expect(events).toContainEqual({
      kind: 'message',
      severity: 'warn',
      text: 'site: domain-ownership-required',
    });
    expect(events.map(stepLine)).toContain('finished apply failed');
  });

  test('a thrown defect closes the open steps as failed and still records the result', async () => {
    const app = makeAppDir('hello-steps-defect');
    const events: DeployEvent[] = [];
    const brokenContainer: ContainerDescriptor = {
      ...fakeContainerDescriptor(),
      ensure: async (input) => ({
        input,
        get alchemyStage(): string {
          throw new Error('container bug');
        },
        serialize: () => JSON.stringify({ input }),
      }),
    };
    const config = fakeConfig();
    const extension = config.extensions[0];
    if (extension === undefined) throw new Error('unreachable');

    const outcome = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...config,
            extensions: [
              { ...extension, container: brokenContainer },
              ...config.extensions.slice(1),
            ],
          }),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          onEvent: (event) => events.push(event),
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      ).catch((error: unknown) => error),
    );

    expect(outcome).toBeInstanceOf(Error);
    expect(events.map(stepLine)).toEqual([
      'started prepare',
      'finished prepare ok',
      'started assemble',
      'started assemble-service:hello-steps-defect.app',
      'finished assemble-service:hello-steps-defect.app ok',
      'finished assemble ok',
      'started connect',
      'finished connect failed',
      'started record',
      'finished record ok',
    ]);
  });

  test('a failed step and every step around it close as failed, and the result is still recorded', async () => {
    const app = makeAppDir('hello-steps-fail');
    const events: DeployEvent[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          onEvent: (event) => events.push(event),
        },
        {
          appConvergeEntry: appConvergeEntry(applied),
          runAssembler: async () => {
            throw new Error('no built entry');
          },
        },
      ),
    );

    expect(result.ok).toBe(false);
    expect(events.map(stepLine)).toEqual([
      'started prepare',
      'finished prepare ok',
      'started assemble',
      'started assemble-service:hello-steps-fail.app',
      'finished assemble-service:hello-steps-fail.app failed',
      'finished assemble failed',
      'started record',
      'finished record ok',
    ]);
  });

  test('a deploy that converged but could not write its run report succeeds, with DEPLOY.REPORT_UNWRITABLE as its reportFailure', async () => {
    const app = makeAppDir('hello-steps-report');
    const events: DeployEvent[] = [];
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof deployWithDeps>>;
    try {
      result = await deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          // A path under a regular file can never be created.
          reportPath: path.join(app.dir, 'package.json', 'report.json'),
          onEvent: (event) => events.push(event),
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      );
    } finally {
      warnSpy.mockRestore();
    }

    if (!result.ok) throw result.failure;
    expect(result.value.summary.app).toBe('hello-steps-report');
    expect(result.value.reportFailure?.code).toBe('DEPLOY.REPORT_UNWRITABLE');
    expect(result.value.reportFailure?.message).toContain(
      path.join(app.dir, 'package.json', 'report.json'),
    );
    expect(result.value.reportFailure?.why).toBe(
      'The deploy finished, but a tool waiting for the run report would not find it.',
    );
    expect(events.map(stepLine).slice(-2)).toEqual(['started record', 'finished record failed']);
  });

  test('a deploy that failed keeps its own failure, with the report it could not write as its reportFailure', async () => {
    const app = makeAppDir('hello-steps-report-failed');
    const reportPath = path.join(app.dir, 'package.json', 'report.json');

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          reportPath,
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(async () => FAILED) },
      ),
    );

    if (result.ok) throw new Error('expected the deploy to fail');
    expect(result.failure.code).toBe('DEPLOY.ENGINE_FAILED');
    expect(result.failure.reportFailure).toMatchObject({
      code: 'DEPLOY.REPORT_UNWRITABLE',
      meta: { path: reportPath },
    });
  });

  test('a deploy that throws a defect still writes its run report, then throws', async () => {
    const app = makeAppDir('hello-steps-report-defect');
    const reportPath = path.join(app.dir, 'run.json');
    const defect = 'the apply finished without running the deployment report';

    await expect(
      silently(() =>
        // The real deploy, with a stand-in converge that never runs the report hook: a defect.
        deployWithRealDeps(
          {
            config: composerConfig(fakeConfig()),
            entry: app.entryPath,
            environment: 'ci-7',
            cwd: app.dir,
            reportPath,
          },
          { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
        ),
      ),
    ).rejects.toThrow(defect);
    expect(JSON.parse(fs.readFileSync(reportPath, 'utf8'))).toMatchObject({
      version: RUN_REPORT_VERSION,
      outcome: 'failed',
      failure: { code: 'DEPLOY.UNEXPECTED', summary: defect },
    });
  });

  test('an onEvent that throws cannot fail the deploy', async () => {
    const app = makeAppDir('hello-steps-throw');

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          onEvent: () => {
            throw new Error('renderer bug');
          },
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      ),
    );

    expect(result.ok).toBe(true);
  });
});

describe('executorLoadFailure()', () => {
  test("a load failure names the failing operation in DEPS.EXECUTOR_UNLOADABLE's summary and why", () => {
    for (const operation of ['deploy', 'destroy', 'dev', 'log'] as const) {
      const failure = executorLoadFailure(operation, new Error('import blew up'));
      expect(failure.code).toBe('DEPS.EXECUTOR_UNLOADABLE');
      expect(failure.message).toBe(`Could not load the ${operation} executor: import blew up`);
      expect(failure.why).toContain(`The ${operation} operation's executor`);
    }
  });
});

describe('destroy()', () => {
  test('destroy passes the environment into runPipeline, so Load resolves values over environment.name', async () => {
    const app = makeAppDir();
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
    fs.writeFileSync(
      app.entryPath,
      [
        `import { appRoot, resolve, service } from ${JSON.stringify(coreIndex)};`,
        '',
        "export default appRoot('fixture-app', ({ environment, provision }) => {",
        '  const label = resolve([environment.name], ([name]) => {',
        '    globalThis.resolvedEnvironments.push(name);',
        '    return name;',
        '  });',
        '  provision(',
        '    service({',
        "      name: 'app',",
        "      extension: 'fixture-extension',",
        "      type: 'fixture/compute',",
        '      inputs: {},',
        '      params: {},',
        "      input: { '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } },",
        "      build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' },",
        '    }),',
        "    { id: 'app', input: { environment: label } },",
        '  );',
        '});',
        '',
      ].join('\n'),
    );
    const seen: string[] = [];
    Object.assign(globalThis, { resolvedEnvironments: seen });

    try {
      const result = await silently(() =>
        destroyWithDeps(
          {
            config: composerConfig(fakeConfig()),
            entry: app.entryPath,
            environment: 'staging',
            cwd: app.dir,
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(applied),
          },
        ),
      );

      expect(result.ok).toBe(true);
      expect(seen).toEqual(['staging']);
    } finally {
      Reflect.deleteProperty(globalThis, 'resolvedEnvironments');
    }
  });

  test('destroy locates the container for the environment it names', async () => {
    for (const environment of ['staging', 'production']) {
      const app = makeAppDir();
      fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
      fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
      const containerCalls: ContainerCall[] = [];

      const result = await silently(() =>
        destroyWithDeps(
          {
            config: composerConfig(fakeConfig({}, { calls: containerCalls, alchemyStage: 'br_x' })),
            entry: app.entryPath,
            environment,
            cwd: app.dir,
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(applied),
          },
        ),
      );

      expect(result.ok).toBe(true);
      expect(containerCalls[0]).toEqual({
        op: 'locate',
        input: { appName: 'fixture-app', environment },
      });
    }
  });

  test.each([
    ['missing', undefined],
    ['empty', ''],
  ])(
    'a %s environment fails with DEPLOY.ENVIRONMENT_REQUIRED before any work',
    async (_label, environment) => {
      const app = makeAppDir();
      const containerCalls: ContainerCall[] = [];
      const input = {
        config: composerConfig(fakeConfig({}, { calls: containerCalls })),
        entry: app.entryPath,
        environment,
        cwd: app.dir,
      };

      const result = await silently(() =>
        destroyWithDeps(input as DestroyInput, {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        }),
      );

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('unreachable');
      expect(result.failure.code).toBe('DEPLOY.ENVIRONMENT_REQUIRED');
      expect(containerCalls).toEqual([]);
    },
  );

  test('destroy refuses a section the CLI would refuse, before locating anything or converging', async () => {
    const app = makeAppDir();
    let converged = false;

    const result = await silently(() =>
      destroyWithDeps(
        {
          config: { value: {} as PrismaAppConfig, file: 'prisma.config.ts' },
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            converged = true;
            return APPLIED;
          }),
        },
      ),
    );

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure).toMatchObject({
      code: 'CONFIG.FIELD_INVALID',
      meta: { field: 'extensions' },
    });
    expect(converged).toBe(false);
  });

  test('locate returning undefined is a structured failure naming the app and environment', async () => {
    const app = makeAppDir();
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');

    const result = await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig(fakeConfig({}, { notFound: true })),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEPLOY.TARGET_NOT_FOUND');
    expect(result.failure.message).toBe(
      'Nothing deployed for fixture-app in the environment staging.',
    );
    expect(result.failure.fix).toBe('Deploy it first.');
  });

  /** Behaves like the released 0.35.0 extension: it keeps the input it is given, but its `deserialize` rebuilds only `{ appName, stage }`. */
  function releasedExtensionContainer(): ContainerDescriptor {
    const instance = (input: LocateContainerInput): ContainerInstance => ({
      input,
      serialize: () => JSON.stringify({ input }),
    });
    return {
      ensure: async (input) => instance(input),
      locate: async (input) => instance(input),
      remove: async () => {
        throw new Error('remove must not run');
      },
      deserialize: (serialized) => {
        const parsed = JSON.parse(serialized) as { input: { appName: string; stage?: string } };
        const { appName, stage } = parsed.input;
        return instance({ appName, stage } as unknown as LocateContainerInput);
      },
    };
  }

  function withContainer(config: PrismaAppConfig, container: ContainerDescriptor): PrismaAppConfig {
    const [extension, ...rest] = config.extensions;
    if (extension === undefined) throw new Error('unreachable');
    return { ...config, extensions: [{ ...extension, container }, ...rest] };
  }

  async function runAgainst(action: 'deploy' | 'destroy', config: PrismaAppConfig) {
    const app = makeAppDir();
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
    const ran: string[] = [];
    const input = {
      config: composerConfig(config),
      entry: app.entryPath,
      environment: 'staging',
      cwd: app.dir,
    };
    const deps = {
      runAssembler: fakeAssembler,
      appConvergeEntry: appConvergeEntry(async () => {
        ran.push('alchemy');
        return APPLIED;
      }),
    };
    const result =
      action === 'deploy'
        ? await silently(() => deployWithDeps(input, deps))
        : await silently(() => destroyWithDeps(input, deps));
    return { result, ran };
  }

  const recordingHooks = (ran: string[]) => ({
    preflight: async () => {
      ran.push('preflight');
      return undefined;
    },
    teardown: async () => void ran.push('teardown'),
  });

  test.each(['deploy', 'destroy'] as const)(
    '%s refuses an extension older than this Composer, before preflight, Alchemy, teardown or removal',
    async (action) => {
      const hookRuns: string[] = [];
      const config = withContainer(
        fakeConfig(recordingHooks(hookRuns)),
        releasedExtensionContainer(),
      );

      const { result, ran } = await runAgainst(action, config);

      if (result.ok) throw new Error('expected a failure');
      expect(result.failure).toMatchObject({
        code: 'DEPS.EXTENSION_INCOMPATIBLE',
        message: `The extension fixture-extension is older than the Composer running this ${action}, so it would not resolve the environment staging.`,
        fix: `Install the same Composer version of fixture-extension as the Composer that runs the ${action}.`,
      });
      expect([...ran, ...hookRuns]).toEqual([]);
    },
  );

  test.each(['deploy', 'destroy'] as const)(
    '%s refuses an extension whose deserialize throws on its own container',
    async (action) => {
      const config = withContainer(fakeConfig(), {
        ...releasedExtensionContainer(),
        deserialize: () => {
          throw new Error('unknown payload');
        },
      });

      const { result, ran } = await runAgainst(action, config);

      if (result.ok) throw new Error('expected a failure');
      expect(result.failure.code).toBe('DEPS.EXTENSION_INCOMPATIBLE');
      expect(ran).toEqual([]);
    },
  );

  test.each(['deploy', 'destroy'] as const)(
    '%s accepts an extension of the same Composer version',
    async (action) => {
      const hookRuns: string[] = [];

      const { result, ran } = await runAgainst(action, fakeConfig(recordingHooks(hookRuns)));

      expect(result.ok).toBe(true);
      expect(ran).toEqual(['alchemy']);
    },
  );

  /** A destroy of an app with deploy state, its converge entry recording each `lower()` call and each request. */
  async function destroyRecording(
    converge: Converge,
    opts: {
      readonly order?: string[];
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: DestroyEvent) => void;
      readonly redaction?: SecretRedaction;
    } = {},
  ) {
    const app = makeAppDir('hello-destroy');
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
    const order = opts.order ?? [];
    const lowered: LowerOptions[] = [];
    const requests: ConvergeRequest[] = [];
    const containerCalls: ContainerCall[] = [];
    const credentials = { workspaceId: 'ws_destroy', client: {} };
    const result = await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig(
            fakeConfig(
              { teardown: async () => void order.push('teardown') },
              {
                calls: containerCalls,
                alchemyStage: 'br_destroy',
                onRemove: () => void order.push('remove'),
              },
            ),
          ),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
          signal: opts.signal,
          onEvent: opts.onEvent,
        },
        {
          runAssembler: fakeAssembler,
          credentials,
          redaction: opts.redaction,
          appConvergeEntry: {
            ...appConvergeEntry(async (request) => {
              requests.push(request);
              order.push('converge');
              return converge(request);
            }),
            lower: (root, config, options) => {
              lowered.push(options);
              return lower(root, config, options);
            },
          },
        },
      ),
    );
    return { app, result, order, lowered, requests, containerCalls, credentials };
  }

  test('destroy lowers the app with the located containers and the credentials, and converges it as a destroy in this process', async () => {
    const signal = new AbortController().signal;
    const { app, result, lowered, requests, containerCalls, credentials } = await destroyRecording(
      applied,
      { signal },
    );

    if (!result.ok) throw result.failure;
    expect(containerCalls.map((call) => call.op)).toEqual(['locate', 'remove']);
    expect(lowered).toHaveLength(1);
    expect(lowered[0]?.containers.get('fixture-extension')?.input).toEqual({
      appName: 'hello-destroy',
      environment: 'staging',
    });
    expect(lowered[0]?.preflightPayloads.size).toBe(0);
    expect(lowered[0]?.credentials).toBe(credentials);
    expect(lowered[0]?.preparedNodeAddresses).toEqual(['hello-destroy', 'hello-destroy.app']);
    expect(lowered[0]?.report).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      operation: 'destroy',
      stage: 'br_destroy',
      cwd: app.dir,
      env: {},
    });
    expect(requests[0]?.signal).toBe(signal);
    expect(requests[0]?.stack.stackName).toBe('hello-destroy');
  });

  test('a successful destroy converges, then runs every teardown, then every container removal, and writes nothing under .prisma-composer', async () => {
    const { app, result, order } = await destroyRecording(applied);

    expect(result.ok).toBe(true);
    expect(order).toEqual(['converge', 'teardown', 'remove']);
    expect(fs.existsSync(path.join(app.dir, '.prisma-composer'))).toBe(false);
  });

  test.each([
    [
      'interrupted',
      { kind: 'interrupted' },
      'DEPLOY.INTERRUPTED',
      'The destroy was interrupted.',
      'Destroy again to finish.',
    ],
    [
      'failed',
      FAILED,
      'DEPLOY.ENGINE_FAILED',
      'Alchemy could not destroy the app.\nProviderError: the provider refused',
      undefined,
    ],
    [
      'refused while another converge runs',
      { kind: 'refused', reason: 'already-running' },
      'DEPLOY.CONVERGE_RUNNING',
      'Another deploy, destroy or `prisma dev` converge is already running in this process.',
      'Wait for the other one to finish, or run this destroy in its own process.',
    ],
    [
      'refused in a worker thread',
      { kind: 'refused', reason: 'worker-thread' },
      'DEPLOY.WORKER_THREAD',
      'Destroy cannot run in a worker thread when its cwd is not the process working directory.',
      "Call destroy from the main thread, or with the process's working directory as its cwd.",
    ],
  ] as const)(
    'a converge that is %s fails the destroy with its code, and no teardown or container removal runs',
    async (_label, outcome, code, message, fix) => {
      const { result, order } = await destroyRecording(async () => outcome);

      if (result.ok) throw new Error('expected a failure');
      expect(result.failure.code).toBe(code);
      expect(result.failure.message).toBe(message);
      if (fix !== undefined) expect(result.failure.fix).toBe(fix);
      expect(order).toEqual(['converge']);
    },
  );

  test('a converge that rejects fails the destroy with DEPLOY.ENGINE_FAILED, and no teardown or container removal runs', async () => {
    const { result, order } = await destroyRecording(async () => {
      throw new Error('the converge broke');
    });

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure.code).toBe('DEPLOY.ENGINE_FAILED');
    expect(result.failure.message).toBe('Alchemy could not destroy the app.\nthe converge broke');
    expect(order).toEqual(['converge']);
  });

  test("destroy reports deploy's steps, each resource it removes and Alchemy's log lines, redacted", async () => {
    const events: DestroyEvent[] = [];
    const secret = 'destroy-secret-value-4e1d';
    const redaction = new SecretRedaction({});
    redaction.addCredentialLookingValues([secret]);

    const { result } = await destroyRecording(
      async (request) => {
        request.onEvent?.({
          kind: 'resource',
          fqn: 'hello-destroy.app',
          resourceType: 'Prisma.Compute',
          status: 'deleting',
          phase: 'running',
        });
        request.onEvent?.({ kind: 'log', severity: 'info', text: `removing ${secret}` });
        request.output?.(`plan: delete 1 (${secret})\n`);
        request.onEvent?.({
          kind: 'resource',
          fqn: 'hello-destroy.app',
          resourceType: 'Prisma.Compute',
          status: 'deleted',
          phase: 'done',
        });
        return APPLIED;
      },
      { onEvent: (event) => events.push(event), redaction },
    );

    expect(result.ok).toBe(true);
    expect(events.map(stepLine)).toEqual([
      'started prepare',
      'finished prepare ok',
      'started assemble',
      'started assemble-service:hello-destroy.app',
      'finished assemble-service:hello-destroy.app ok',
      'finished assemble ok',
      'started connect',
      'finished connect ok',
      'started apply',
      'started apply-resource:hello-destroy.app',
      'message removing [redacted]',
      'message plan: delete 1 ([redacted])',
      'finished apply-resource:hello-destroy.app ok',
      'finished apply ok',
      'started record',
      'finished record ok',
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  test('the no-local-deploy-state event fires before the app is assembled', async () => {
    const app = makeAppDir();
    const order: string[] = [];

    const result = await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
          onEvent: (event) => {
            if (event.kind === 'no-local-deploy-state') order.push(event.kind);
          },
        },
        {
          runAssembler: async (node) => {
            order.push('assemble');
            return fakeAssembler(node);
          },
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(result.ok).toBe(true);
    expect(order).toEqual(['no-local-deploy-state', 'assemble']);
  });

  test('no event fires when .alchemy holds state', async () => {
    const app = makeAppDir();
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
    const events: string[] = [];

    await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
          onEvent: (event) => void events.push(event.kind),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(events).not.toContain('no-local-deploy-state');
  });
});

interface Endpoint {
  readonly address: string;
  readonly url: string;
}

function localContainer(environment = 'dev'): ContainerInstance {
  return { input: { appName: 'app', environment }, serialize: () => environment };
}

function fakeAttachment(
  endpoints: readonly Endpoint[],
  logs: LocalTargetAttachment['logs'],
): LocalTargetAttachment {
  return {
    startServices: () => Promise.resolve(),
    stopApp: () => Promise.resolve(),
    endpoints: () => Promise.resolve(endpoints),
    logs,
  };
}

function linesAttachment(
  endpoints: readonly Endpoint[],
  lines: readonly LogLine[],
): LocalTargetAttachment {
  return fakeAttachment(endpoints, async function* () {
    for (const l of lines) yield l;
  });
}

function configWith(attachments: readonly LocalTargetAttachment[]): PrismaAppConfig {
  return {
    extensions: attachments.map((attachment, index) => {
      const descriptor: LocalTargetDescriptor = {
        providers: () => Layer.empty,
        container: {
          ensure: () => Promise.resolve(localContainer()),
          locate: () => Promise.resolve(undefined),
          remove: () => Promise.resolve(),
          deserialize: () => localContainer(),
        },
        attach: () => Promise.resolve(attachment),
      };
      return {
        id: `x${String(index)}`,
        nodes: {
          svc: {
            kind: 'service',
            provision: unused,
            serialize: unused,
            package: unused,
            deploy: unused,
          },
        },
        localTarget: () => Promise.resolve(descriptor),
      };
    }),
    state: { extension: 'x0', create: unused },
  };
}

function identityFor(attachments: readonly LocalTargetAttachment[]): AppIdentity {
  return { config: configWith(attachments), name: 'app' };
}

async function collect(lines: AsyncIterable<LogLine>): Promise<LogLine[]> {
  const out: LogLine[] = [];
  for await (const line of lines) out.push(line);
  return out;
}

/** A config whose one extension both deploys the fixture nodes and offers a local target — what dev() needs end to end. */
function devConfigWith(
  attachment: LocalTargetAttachment,
  environments: string[] = [],
  deserialize: (serialized: string) => ContainerInstance = localContainer,
  preflight?: LocalTargetDescriptor['preflight'],
): PrismaAppConfig {
  const descriptor: LocalTargetDescriptor = {
    providers: () => Layer.empty,
    teardown: (input) => {
      environments.push(`teardown:${input.environment}`);
      return Promise.resolve();
    },
    preflight: (input) => {
      environments.push(`preflight:${input.environment}`);
      return preflight?.(input) ?? Promise.resolve({ payload: undefined, plainVariableText: {} });
    },
    emulators: (input) => {
      environments.push(`emulators:${input.devDir}`);
      return Promise.resolve();
    },
    container: {
      ensure: (input) => {
        environments.push(`ensure:${input.environment}`);
        return Promise.resolve(localContainer(input.environment));
      },
      locate: () => Promise.resolve(undefined),
      remove: () => Promise.resolve(),
      deserialize,
    },
    attach: (input) => {
      environments.push(`attach:${input.devDir}`);
      return Promise.resolve(attachment);
    },
  };
  return {
    extensions: [
      {
        id: 'fixture-extension',
        nodes: {
          'fixture/compute': {
            kind: 'service',
            provision: unused,
            serialize: unused,
            package: unused,
            deploy: unused,
          },
        },
        localTarget: () => Promise.resolve(descriptor),
      },
      { id: 'fixture-build', nodes: { node: { kind: 'build', assemble: unused } } },
    ],
    state: { extension: 'fixture-extension', create: unused },
  };
}

describe.skipIf(process.platform !== 'win32')('local operations on Windows', () => {
  test('dev and log return their platform refusal before touching the pipeline', async () => {
    const devResult = await silently(() =>
      devInThisThread({ entry: 'service.ts', config: composerConfig(fakeConfig()) }, {}),
    );
    const logResult = await silently(() =>
      logWithDeps({ entry: 'service.ts', config: composerConfig(fakeConfig()) }, {}),
    );

    expect(devResult.ok).toBe(false);
    if (devResult.ok) throw new Error('unreachable');
    expect(devResult.failure.code).toBe('DEV.PLATFORM_UNSUPPORTED');

    expect(logResult.ok).toBe(false);
    if (logResult.ok) throw new Error('unreachable');
    expect(logResult.failure.code).toBe('LOG.PLATFORM_UNSUPPORTED');
  });
});

describe.skipIf(process.platform === 'win32')('dev()', () => {
  const runningAttachment: LocalTargetAttachment = {
    startServices: () => Promise.resolve(),
    stopApp: () => Promise.resolve(),
    endpoints: () => Promise.resolve([]),
    logs: async function* () {},
  };

  /** Runs a detached dev session and returns what it lowered and converged. */
  async function convergedDev(preflight: LocalTargetDescriptor['preflight']): Promise<{
    readonly lowered: LowerOptions[];
    readonly requests: ConvergeRequest[];
    readonly providerCalls: Parameters<typeof localTargetProviders>[];
    readonly providers: ReturnType<typeof localTargetProviders>;
    readonly state: ReturnType<typeof devState>;
    readonly appDir: string;
  }> {
    const app = makeAppDir('hello-dev');
    const providers = Layer.empty;
    const state = devState();
    const providerCalls: Parameters<typeof localTargetProviders>[] = [];
    const lowered: LowerOptions[] = [];
    const requests: ConvergeRequest[] = [];
    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(runningAttachment, [], localContainer, preflight)),
          entry: app.entryPath,
          cwd: app.dir,
          detach: true,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: {
            ...appConvergeEntry(async (request) => {
              requests.push(request);
              return APPLIED;
            }),
            lower: (root, config, opts) => {
              lowered.push(opts);
              return lower(root, config, opts);
            },
            localTargetProviders: (...args) => {
              providerCalls.push(args);
              return providers;
            },
            devState: () => state,
          },
        },
      ),
    );
    expect(result.ok).toBe(true);
    return { lowered, requests, providerCalls, providers, state, appDir: app.dir };
  }

  test("the dev preflight's payload reaches lower() as a value, and the converge sets no environment variable", async () => {
    const { lowered, requests } = await convergedDev(() =>
      Promise.resolve({ payload: 'dev:{"absentVariables":[]}', plainVariableText: {} }),
    );

    expect(lowered).toHaveLength(1);
    expect(lowered[0]?.preflightPayloads).toEqual(
      new Map([['fixture-extension', 'dev:{"absentVariables":[]}']]),
    );
    expect(lowered[0]?.containers?.get('fixture-extension')?.serialize()).toBe('dev');
    expect(requests.map((request) => request.env)).toEqual([{}]);
  }, 15_000);

  test.each([
    ['a string', 'dev:{"absentVariables":[]}'],
    ['undefined', undefined],
  ])(
    'a local target whose dev preflight returns %s, as one built for an older core does, fails dev naming the extension',
    async (_, returned) => {
      const app = makeAppDir('hello-dev');
      let converged = false;
      const result = await silently(() =>
        devInThisThread(
          {
            config: composerConfig(
              devConfigWith(runningAttachment, [], localContainer, () =>
                Promise.resolve(returned as never),
              ),
            ),
            entry: app.entryPath,
            cwd: app.dir,
            detach: true,
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(async () => {
              converged = true;
              return APPLIED;
            }),
          },
        ),
      );

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('unreachable');
      expect(result.failure.code).toBe('DEV.PREFLIGHT_FAILED');
      expect(result.failure.message).toBe(
        'The extension "fixture-extension" returned a dev preflight result prisma dev cannot read: its local target was built for an older @prisma/composer. Upgrade "fixture-extension" to a version built for the @prisma/composer this app uses.',
      );
      expect(converged).toBe(false);
    },
    15_000,
  );

  test('dev lowers against the local providers and state store, and converges as a deploy in this process, starting no Alchemy child', async () => {
    const { lowered, requests, providerCalls, providers, state, appDir } = await convergedDev(() =>
      Promise.resolve({ payload: undefined, plainVariableText: {} }),
    );

    expect(lowered[0]?.providers).toBe(providers);
    expect(lowered[0]?.state).toBe(state);
    expect(providerCalls).toHaveLength(1);
    const [resolved, containers, devDir] = providerCalls[0] ?? [];
    expect([...(resolved?.keys() ?? [])]).toEqual(['fixture-extension']);
    expect(containers?.get('fixture-extension')?.serialize()).toBe('dev');
    expect(devDir).toBe(path.join(appDir, '.prisma-composer', 'dev', 'dev'));
    expect(lowered[0]?.environment).toBe('dev');
    expect(requests.map(({ operation, stage }) => ({ operation, stage }))).toEqual([
      { operation: 'deploy', stage: 'dev' },
    ]);
  }, 15_000);

  test('a throw after services start (endpoint merge) is a pipeline failure, and the started services are stopped again', async () => {
    const app = makeAppDir('hello-dev');
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => {
        stops += 1;
        return Promise.resolve();
      },
      endpoints: () => Promise.reject(new Error('emulator admin refused the connection')),
      logs: async function* () {},
    };

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => APPLIED),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.ATTACH_FAILED');
    expect(result.failure.message).toBe('emulator admin refused the connection');
    expect(stops).toBe(1);
  }, 15_000);

  test('dev hands the local target the environment dev, and runs Alchemy under the stage dev', async () => {
    const app = makeAppDir('hello-dev');
    const environments: string[] = [];
    const stages: string[] = [];

    await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(linesAttachment([], []), environments)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async (input) => {
            stages.push(input.stage);
            return FAILED;
          }),
        },
      ),
    );

    const devDir = path.join(app.dir, '.prisma-composer', 'dev', 'dev');
    expect(environments).toEqual([
      'ensure:dev',
      'preflight:dev',
      `emulators:${devDir}`,
      `attach:${devDir}`,
    ]);
    expect(stages).toEqual(['dev']);
    expect(fs.readFileSync(path.join(devDir, 'environment-name'), 'utf8')).toBe('dev\n');
  }, 15_000);

  test('an environment whose folder records another name, as Dev and dev share one on macOS, fails with DEV.ENVIRONMENT_NAME_MISMATCH before teardown', async () => {
    const app = makeAppDir('hello-dev');
    const environments: string[] = [];
    const devDir = path.join(app.dir, '.prisma-composer', 'dev', 'Dev');
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'environment-name'), 'dev\n');

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(linesAttachment([], []), environments)),
          entry: app.entryPath,
          environment: 'Dev',
          fresh: true,
          cwd: app.dir,
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(async () => APPLIED) },
      ),
    );

    expect(result).toMatchObject({
      ok: false,
      failure: {
        code: 'DEV.ENVIRONMENT_NAME_MISMATCH',
        meta: { recorded: 'dev', environment: 'Dev' },
      },
    });
    expect(environments).toEqual(['ensure:Dev']);
  }, 15_000);

  test("--environment runs that environment's copy: its own folder and Alchemy stage, and --fresh tears down only it; no stack file is written", async () => {
    const app = makeAppDir('hello-dev');
    const environments: string[] = [];
    const runs: { stage: string; cwd: string }[] = [];

    await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(linesAttachment([], []), environments)),
          entry: app.entryPath,
          environment: 'feature/x',
          fresh: true,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async (request) => {
            runs.push({ stage: request.stage, cwd: request.cwd });
            return FAILED;
          }),
        },
      ),
    );

    const devDir = path.join(app.dir, '.prisma-composer', 'dev', 'feature%2Fx');
    expect(environments).toEqual([
      'ensure:feature/x',
      'teardown:feature/x',
      'preflight:feature/x',
      `emulators:${devDir}`,
      `attach:${devDir}`,
    ]);
    expect(runs).toEqual([{ stage: 'feature/x', cwd: app.dir }]);
    expect(fs.existsSync(path.join(devDir, 'alchemy.run.ts'))).toBe(false);
    expect(fs.readdirSync(devDir)).toEqual(['environment-name']);
  }, 15_000);

  test.each([
    ['resolves another environment', () => localContainer('production')],
    [
      'cannot read its own container',
      () => {
        throw new Error('unknown payload');
      },
    ],
  ])(
    'refuses a local target extension that %s with DEPS.EXTENSION_INCOMPATIBLE, before teardown, preflight, emulators or Alchemy',
    async (_case, deserialize) => {
      const app = makeAppDir('hello-dev');
      const environments: string[] = [];
      let converged = false;

      const result = await silently(() =>
        devInThisThread(
          {
            config: composerConfig(
              devConfigWith(linesAttachment([], []), environments, deserialize),
            ),
            entry: app.entryPath,
            environment: 'test',
            fresh: true,
            cwd: app.dir,
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(async () => {
              converged = true;
              return APPLIED;
            }),
          },
        ),
      );

      if (result.ok) throw new Error('expected a failure');
      expect(result.failure).toMatchObject({
        code: 'DEPS.EXTENSION_INCOMPATIBLE',
        message:
          'The extension fixture-extension is older than the Composer running `prisma dev`, so it would not resolve the environment test.',
        fix: 'Install the same Composer version of fixture-extension as the Composer that runs `prisma dev`.',
      });
      expect(environments).toEqual(['ensure:test']);
      expect(converged).toBe(false);
    },
    15_000,
  );

  test('a failed first converge stops the services it started before returning DEV.CONVERGE_FAILED', async () => {
    const app = makeAppDir('hello-dev');
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => {
        stops += 1;
        return Promise.resolve();
      },
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => FAILED),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.CONVERGE_FAILED');
    expect(stops).toBe(1);
  }, 15_000);

  test('a converge that throws still stops the app services', async () => {
    const app = makeAppDir('hello-dev');
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => {
        stops += 1;
        return Promise.resolve();
      },
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            throw new Error('outcome.reasons is not iterable');
          }),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.CONVERGE_FAILED');
    expect(stops).toBe(1);
  }, 15_000);

  test('a startServices that throws mid-start is rolled back: the partially-started attachment is stopped again', async () => {
    const app = makeAppDir('hello-dev');
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      // Models a partial start: some services came up before the throw, so
      // the rollback must stop this attachment even though startServices
      // never returned.
      startServices: () => Promise.reject(new Error('service two failed to bind its port')),
      stopApp: () => {
        stops += 1;
        return Promise.resolve();
      },
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => APPLIED),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.SERVICE_START_FAILED');
    expect(result.failure.message).toBe('service two failed to bind its port');
    expect(stops).toBe(1);
  }, 15_000);

  /**
   * The session keeps the config it started with. When a rebuild's converge
   * finds the section changed in more than its app, the change is reported and
   * rebuilds stop until the user restarts dev.
   */
  test('a rebuild whose converge finds the section changed is reported once, and rebuilds stop until dev restarts', async () => {
    const app = makeAppDir('hello-dev');
    const configFile = path.join(app.dir, 'prisma.config.ts');
    const events: DevEvent[] = [];
    const jobs: DevConvergeJob[] = [];
    const watchers: { paths: readonly string[]; onChange: () => void }[] = [];
    const until = async (done: () => boolean) => {
      for (let waited = 0; !done() && waited < 5_000; waited += 25) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const configChanges = () => events.filter((event) => event.kind === 'config-changed');

    await silently(async () => {
      const start = await devWithDeps(
        {
          config: composerConfig(devConfigWith(runningAttachment)),
          entry: app.entryPath,
          cwd: app.dir,
          onEvent: (event) => void events.push(event),
        },
        {
          runAssembler: fakeAssembler,
          runDevConverge: async (job) => {
            jobs.push(job);
            return jobs.length === 1
              ? { kind: 'outcome', outcome: APPLIED, appFiles: [], sectionFingerprint: 'first' }
              : { kind: 'config-changed', reason: 'section', appFiles: [] };
          },
          watch: (targets, onChange) => {
            watchers.push({ paths: targets.flatMap((t) => t.paths), onChange });
            return { ready: Promise.resolve(), stop: () => undefined };
          },
        },
      );
      if (!start.ok) throw new Error('expected a started session');
      const configWatcher = watchers.find((w) => w.paths.includes(configFile));
      if (configWatcher === undefined) throw new Error('expected prisma.config.ts to be watched');

      configWatcher.onChange();
      await until(() => configChanges().length >= 1);
      configWatcher.onChange();
      await new Promise((resolve) => setTimeout(resolve, 200));

      await start.value.stop();
      await start.value.closed;
    });

    expect(jobs.map((job) => job.sectionFingerprint)).toEqual([undefined, 'first']);
    expect(configChanges()).toEqual([
      { kind: 'config-changed', file: configFile, reason: 'section' },
    ]);
  }, 20_000);

  test('a failing watcher is reported as a watch-error and dev keeps running', async () => {
    const app = makeAppDir('hello-dev');
    const events: DevEvent[] = [];
    let converges = 0;
    const onErrors: ((error: unknown) => void)[] = [];
    const onChanges: (() => void)[] = [];

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(runningAttachment)),
          entry: app.entryPath,
          cwd: app.dir,
          onEvent: (event) => void events.push(event),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            converges += 1;
            return APPLIED;
          }),
          watch: (_targets, onChange, onError) => {
            onChanges.push(onChange);
            if (onError !== undefined) onErrors.push(onError);
            return { ready: Promise.resolve(), stop: () => undefined };
          },
        },
      );
      if (!start.ok) throw new Error('expected a started session');
      for (const onError of onErrors) onError(new Error('EMFILE: too many open files'));
      for (const onChange of onChanges) onChange();
      for (let waited = 0; converges < 2 && waited < 5_000; waited += 25) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await start.value.stop();
    });

    expect(events).toContainEqual({ kind: 'watch-error', message: 'EMFILE: too many open files' });
    expect(converges).toBe(2);
  }, 15_000);

  /**
   * A rebuild re-assembles every service's artifact directory, and the
   * converge reads those directories. A second rebuild starting while the
   * first converge is still running rewrites them underneath it, and one
   * process runs one converge at a time.
   */
  test('a build change during a rebuild waits for it, and later changes coalesce into one rebuild', async () => {
    const app = makeAppDir('hello-dev');
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };
    let buildChange: () => void = () => undefined;
    let converges = 0;
    let running = 0;
    let mostRunning = 0;
    const releases: (() => void)[] = [];
    const until = async (done: () => boolean) => {
      for (let waited = 0; !done() && waited < 5_000; waited += 10) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: async (node: ServiceNode) => ({
            ...(await fakeAssembler(node)),
            watch: [path.join(app.dir, 'built.txt')],
          }),
          appConvergeEntry: appConvergeEntry(async () => {
            converges += 1;
            running += 1;
            mostRunning = Math.max(mostRunning, running);
            if (converges > 1) await new Promise<void>((resolve) => releases.push(resolve));
            running -= 1;
            return APPLIED;
          }),
          watch: (targets, onChange) => {
            if (targets.some((t) => t.paths.includes(path.join(app.dir, 'built.txt')))) {
              buildChange = onChange;
            }
            return { ready: Promise.resolve(), stop: () => undefined };
          },
        },
      );
      if (!start.ok) throw new Error('expected a started session');

      buildChange();
      await until(() => converges === 2);
      buildChange();
      buildChange();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(converges).toBe(2);

      releases.shift()?.();
      await until(() => converges === 3);
      releases.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(converges).toBe(3);
      expect(mostRunning).toBe(1);
      await start.value.stop();
    });
  }, 15_000);

  /** A started dev session whose build watch the test fires by hand. */
  async function devWithBuildWatch(
    app: { dir: string; entryPath: string },
    converge: Converge,
    events: DevEvent[],
    input: { readonly signal?: AbortSignal } = {},
  ) {
    let change: () => void = () => undefined;
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => {
        stops += 1;
        return Promise.resolve();
      },
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };
    const start = await devInThisThread(
      {
        config: composerConfig(devConfigWith(attachment)),
        entry: app.entryPath,
        cwd: app.dir,
        onEvent: (event) => void events.push(event),
        ...input,
      },
      {
        runAssembler: fakeAssembler,
        appConvergeEntry: appConvergeEntry(converge),
        watch: (targets, onChange) => {
          if (targets.some((target) => target.paths.includes(app.entryPath))) change = onChange;
          return { ready: Promise.resolve(), stop: () => undefined };
        },
      },
    );
    return { start, change: () => change(), stops: () => stops };
  }

  const waitUntil = async (done: () => boolean) => {
    for (let waited = 0; !done() && waited < 5_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  test('each converge is a step around its resources, and a failed one closes every step it opened', async () => {
    const app = makeAppDir('hello-dev');
    const events: DevEvent[] = [];
    let converges = 0;

    await silently(async () => {
      const { start, change } = await devWithBuildWatch(
        app,
        async (request) => {
          converges += 1;
          request.onEvent?.({
            kind: 'resource',
            fqn: 'hello-dev.app',
            resourceType: 'Local.Compute',
            status: 'pending',
            phase: 'pending',
          });
          request.onEvent?.({
            kind: 'resource',
            fqn: 'hello-dev.app',
            resourceType: 'Local.Compute',
            status: converges === 1 ? 'created' : 'updating',
            phase: converges === 1 ? 'done' : 'running',
          });
          request.onEvent?.({ kind: 'log', severity: 'info', text: 'applied' });
          return converges === 1 ? APPLIED : FAILED;
        },
        events,
      );
      if (!start.ok) throw start.failure;
      change();
      await waitUntil(() => events.some((event) => event.kind === 'converge-failed'));
      await start.value.stop();
    });

    const steps = events.flatMap((event): object[] => {
      if (event.kind === 'step-started') return [{ started: event.step }];
      if (event.kind === 'step-finished') return [{ finished: event.step, outcome: event.outcome }];
      if (event.kind === 'message') return [{ message: event.text }];
      return [];
    });
    const resource = (converge: string, status: string) => ({
      name: 'apply-resource',
      converge,
      resourceId: 'hello-dev.app',
      resourceType: 'Local.Compute',
      status,
    });
    expect(steps).toEqual([
      { started: { name: 'converge', id: 'dev.converge' } },
      { started: resource('dev.converge', 'created') },
      { finished: resource('dev.converge', 'created'), outcome: 'ok' },
      { message: 'applied' },
      { finished: { name: 'converge', id: 'dev.converge' }, outcome: 'ok' },
      { started: { name: 'converge', id: 'dev.rebuild.1' } },
      { started: resource('dev.rebuild.1', 'updating') },
      { message: 'applied' },
      { finished: resource('dev.rebuild.1', 'updating'), outcome: 'failed' },
      { finished: { name: 'converge', id: 'dev.rebuild.1' }, outcome: 'failed' },
    ]);
  }, 15_000);

  test("stopping during a rebuild's pipeline returns without waiting for it, and the rebuild does not converge", async () => {
    const app = makeAppDir('hello-dev');
    let change: () => void = () => undefined;
    let assembles = 0;
    let release: () => void = () => undefined;
    const assembling = new Promise<void>((resolve) => {
      release = resolve;
    });
    let converges = 0;

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(runningAttachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: async (node: ServiceNode) => {
            assembles += 1;
            if (assembles > 1) await assembling;
            return fakeAssembler(node);
          },
          appConvergeEntry: appConvergeEntry(async () => {
            converges += 1;
            return APPLIED;
          }),
          watch: (targets, onChange) => {
            if (targets.some((target) => target.paths.includes(app.entryPath))) change = onChange;
            return { ready: Promise.resolve(), stop: () => undefined };
          },
        },
      );
      if (!start.ok) throw start.failure;
      change();
      await waitUntil(() => assembles === 2);
      await start.value.stop();
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(converges).toBe(1);
  }, 15_000);

  test('a failed rebuild is reported with its cause, keeps the app running, and the next change converges again', async () => {
    const app = makeAppDir('hello-dev');
    const events: DevEvent[] = [];
    let converges = 0;

    let stopsBeforeStop = -1;
    await silently(async () => {
      const { start, change, stops } = await devWithBuildWatch(
        app,
        async () => {
          converges += 1;
          return converges === 2 ? FAILED : APPLIED;
        },
        events,
      );
      if (!start.ok) throw start.failure;
      change();
      await waitUntil(() => events.some((event) => event.kind === 'converge-failed'));
      change();
      await waitUntil(() => events.filter((event) => event.kind === 'ready').length === 2);
      stopsBeforeStop = stops();
      await start.value.stop();
    });

    expect(events.filter((event) => event.kind === 'converge-failed')).toEqual([
      {
        kind: 'converge-failed',
        code: 'DEV.CONVERGE_FAILED',
        message: 'ProviderError: the provider refused',
        reasons: [{ tag: 'ProviderError', message: 'the provider refused' }],
      },
    ]);
    expect(converges).toBe(3);
    expect(stopsBeforeStop).toBe(0);
  }, 15_000);

  test("a failed rebuild's message shows a structured reason whole, its cause under it, in the engine's diagnostic layout", async () => {
    const app = makeAppDir('hello-dev');
    const events: DevEvent[] = [];
    const why = `The ref declares a policy. ${'w'.repeat(1500)}`;
    const reason = {
      tag: 'Error',
      message: 'hello-dev.db: Composer ran prisma db migrate --to dev on this database.',
      cause: {
        tag: 'MIGRATION.POLICY_MISMATCH',
        message: 'The policies differ.',
        code: 'MIGRATION.POLICY_MISMATCH',
        summary: 'The policies differ.',
        why,
        nextActions: [
          {
            kind: 'run-command' as const,
            label: 'Apply them',
            command: 'prisma db migrate --to dev --permit-policy-change',
          },
        ],
        docsUrl: 'https://docs.example/MIGRATION.POLICY_MISMATCH',
      },
    };
    let converges = 0;

    await silently(async () => {
      const { start, change } = await devWithBuildWatch(
        app,
        async () => {
          converges += 1;
          return converges === 2 ? { kind: 'failed', reasons: [reason] } : APPLIED;
        },
        events,
      );
      if (!start.ok) throw start.failure;
      change();
      await waitUntil(() => events.some((event) => event.kind === 'converge-failed'));
      await start.value.stop();
    });

    expect(events.filter((event) => event.kind === 'converge-failed')).toEqual([
      {
        kind: 'converge-failed',
        code: 'DEV.CONVERGE_FAILED',
        message: [
          'hello-dev.db: Composer ran prisma db migrate --to dev on this database.',
          '  [MIGRATION.POLICY_MISMATCH] The policies differ.',
          `    why: ${why}`,
          '  → Apply them: prisma db migrate --to dev --permit-policy-change',
          '    docs: https://docs.example/MIGRATION.POLICY_MISMATCH',
        ].join('\n'),
        reasons: [reason],
      },
    ]);
  }, 15_000);

  test('stopping the session interrupts the running converge and waits for it before stopping the services', async () => {
    const app = makeAppDir('hello-dev');
    const events: DevEvent[] = [];
    const order: string[] = [];
    let converges = 0;

    await silently(async () => {
      const { start, change } = await devWithBuildWatch(
        app,
        async (request) => {
          converges += 1;
          if (converges === 1) return APPLIED;
          order.push('converging');
          await new Promise<void>((resolve) =>
            request.signal?.addEventListener('abort', () => resolve(), { once: true }),
          );
          await new Promise((resolve) => setTimeout(resolve, 50));
          order.push('lease released');
          return { kind: 'interrupted' };
        },
        events,
      );
      if (!start.ok) throw start.failure;
      change();
      await waitUntil(() => order.includes('converging'));
      await start.value.stop();
      order.push('stopped');
    });

    expect(order).toEqual(['converging', 'lease released', 'stopped']);
    expect(events.some((event) => event.kind === 'converge-failed')).toBe(false);
    expect(events.at(-1)).toEqual({ kind: 'stopped' });
  }, 15_000);

  test('Ctrl-C during the first converge is DEV.INTERRUPTED, and the started services are stopped', async () => {
    const app = makeAppDir('hello-dev');
    const interrupt = new AbortController();
    let stops = 0;

    const result = await silently(async () => {
      const { start, stops: stopCount } = await devWithBuildWatch(
        app,
        async (request) => {
          interrupt.abort();
          return request.signal?.aborted === true ? { kind: 'interrupted' } : APPLIED;
        },
        [],
        { signal: interrupt.signal },
      );
      stops = stopCount();
      return start;
    });

    if (result.ok) throw new Error('expected an interruption');
    expect(result.failure.code).toBe('DEV.INTERRUPTED');
    expect(stops).toBe(1);
  }, 15_000);

  test("aborting dev's signal after the session started stops the session once, as stop() does", async () => {
    const app = makeAppDir('hello-dev');
    const interrupt = new AbortController();
    const events: DevEvent[] = [];
    let converges = 0;

    await silently(async () => {
      const { start, change, stops } = await devWithBuildWatch(
        app,
        async () => {
          converges += 1;
          return APPLIED;
        },
        events,
        { signal: interrupt.signal },
      );
      if (!start.ok) throw start.failure;
      interrupt.abort();
      await start.value.closed;
      change();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stops()).toBe(1);
    });

    expect(events.filter((event) => event.kind === 'stopping')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: 'stopped' });
    expect(converges).toBe(1);
  }, 15_000);

  /** Starts dev whose first converge comes to `first`, and counts the services it stops. */
  async function devWhoseFirstConverge(first: DevConvergeResult) {
    const app = makeAppDir('hello-dev');
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      ...runningAttachment,
      stopApp: () => {
        stops += 1;
        return Promise.resolve();
      },
    };
    const result = await silently(() =>
      devWithDeps(
        { config: composerConfig(devConfigWith(attachment)), entry: app.entryPath, cwd: app.dir },
        { runAssembler: fakeAssembler, runDevConverge: async () => first },
      ),
    );
    return { result, stops };
  }

  test('a first converge that sees other platform variable reads fails dev as changed while starting, naming them, and stops the services', async () => {
    const { result, stops } = await devWhoseFirstConverge({
      kind: 'value-reads-changed',
      change: { added: ['hello-dev.smtpPort'], removed: [], changed: [] },
      appFiles: [],
    });

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure).toMatchObject({
      code: 'DEV.CHANGED_WHILE_STARTING',
      message:
        'The platform variables the app reads changed while dev started: reads of "hello-dev.smtpPort" were added.',
      why: 'An app file was edited after dev loaded it, or a module body builds a different graph each time.',
      fix: 'Run dev again.',
    });
    expect(stops).toBe(1);
  }, 15_000);

  test('a structured error the converge worker raises fails the first converge under its own code, why and fix', async () => {
    const { result, stops } = await devWhoseFirstConverge({
      kind: 'error',
      error: {
        ok: false,
        code: 'DEPS.CONVERGE_UNRESOLVABLE',
        severity: 'error',
        summary: 'Could not load the converge from the app.',
        why: 'dev runs the app install.',
        fix: 'Install @prisma/composer in the app.',
      },
      appFiles: [],
    });

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure).toMatchObject({
      code: 'DEPS.CONVERGE_UNRESOLVABLE',
      message: 'Could not load the converge from the app.',
      why: 'dev runs the app install.',
      fix: 'Install @prisma/composer in the app.',
    });
    expect(stops).toBe(1);
  }, 15_000);

  test('a failed first converge carries its reasons, without a stack file or reproduce command', async () => {
    const app = makeAppDir('hello-dev');

    const result = await silently(async () => {
      const { start } = await devWithBuildWatch(app, async () => FAILED, []);
      return start;
    });

    if (result.ok) throw new Error('expected a failure');
    expect(result.failure.code).toBe('DEV.CONVERGE_FAILED');
    expect(result.failure.message).toBe(
      'The app could not be converged.\nProviderError: the provider refused',
    );
    expect(result.failure.meta).toEqual({
      reasons: [{ tag: 'ProviderError', message: 'the provider refused' }],
    });
    expect(
      fs.existsSync(path.join(app.dir, '.prisma-composer', 'dev', 'dev', 'alchemy.run.ts')),
    ).toBe(false);
  }, 15_000);

  test('an edit to a file that defines the app rebuilds and converges again', async () => {
    const app = makeAppDir('hello-dev');
    const events: DevEvent[] = [];
    let converges = 0;

    await silently(async () => {
      const { start, change } = await devWithBuildWatch(
        app,
        async () => {
          converges += 1;
          return APPLIED;
        },
        events,
      );
      if (!start.ok) throw start.failure;
      fs.appendFileSync(app.entryPath, '// a topology edit\n');
      change();
      await waitUntil(() => converges === 2);
      await start.value.stop();
    });

    expect(converges).toBe(2);
    expect(events.some((event) => event.kind === 'converge-failed')).toBe(false);
  }, 15_000);

  test('every app file the entry loaded is watched, not only the entry and service files', async () => {
    const app = makeAppDir('hello-dev');
    const helper = path.join(app.dir, 'inputs.ts');
    fs.writeFileSync(helper, 'export const inputs = {};\n');
    fs.writeFileSync(
      app.entryPath,
      fs
        .readFileSync(app.entryPath, 'utf8')
        .replace('      inputs: {},', '      inputs,')
        .replace('\nexport default', "\nimport { inputs } from './inputs.ts';\nexport default"),
    );
    let helperChange: (() => void) | undefined;
    let converges = 0;

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(runningAttachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            converges += 1;
            return APPLIED;
          }),
          watch: (targets, onChange) => {
            if (targets.some((target) => target.paths.includes(helper))) helperChange = onChange;
            return { ready: Promise.resolve(), stop: () => undefined };
          },
        },
      );
      if (!start.ok) throw start.failure;
      helperChange?.();
      await waitUntil(() => converges === 2);
      await start.value.stop();
    });

    expect(helperChange).toBeDefined();
    expect(converges).toBe(2);
  }, 15_000);

  test.each([
    ['already-running', 'DEV.CONVERGE_RUNNING'],
    ['worker-thread', 'DEV.WORKER_THREAD'],
  ] as const)(
    'a first converge refused as %s is %s',
    async (reason, code) => {
      const app = makeAppDir('hello-dev');

      const result = await silently(async () => {
        const { start } = await devWithBuildWatch(
          app,
          async () => ({ kind: 'refused', reason }),
          [],
        );
        return start;
      });

      if (result.ok) throw new Error('expected a refusal');
      expect(result.failure.code).toBe(code);
    },
    15_000,
  );

  test("a refused rebuild's converge-failed carries the refusal's code", async () => {
    const app = makeAppDir('hello-dev');
    const events: DevEvent[] = [];
    let converges = 0;

    await silently(async () => {
      const { start, change } = await devWithBuildWatch(
        app,
        async () => {
          converges += 1;
          return converges === 1 ? APPLIED : { kind: 'refused', reason: 'already-running' };
        },
        events,
      );
      if (!start.ok) throw start.failure;
      change();
      await waitUntil(() => events.some((event) => event.kind === 'converge-failed'));
      await start.value.stop();
    });

    expect(events.filter((event) => event.kind === 'converge-failed')).toEqual([
      {
        kind: 'converge-failed',
        code: 'DEV.CONVERGE_RUNNING',
        message: 'Another converge is already running in this process.',
        reasons: [],
      },
    ]);
  }, 15_000);

  test('stop() surfaces a service that refuses to stop as a stop-error event, and still finishes', async () => {
    const app = makeAppDir('hello-dev');
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.reject(new Error('service pid 123 will not die')),
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };
    const events: string[] = [];

    const result = await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
          onEvent: (event) => void events.push(event.kind),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => APPLIED),
        },
      );
      if (!start.ok) throw new Error('expected a started session');
      await start.value.stop();
      await start.value.closed;
      return start;
    });

    expect(result.ok).toBe(true);
    expect(events).toEqual([
      'step-started',
      'step-finished',
      'ready',
      'unwatchable',
      'stopping',
      'stop-error',
      'stopped',
    ]);
  }, 15_000);

  test('the DevSession contract: closed settles only via stop(), stop() is idempotent, and no process signal handler is ever registered', async () => {
    const app = makeAppDir('hello-dev');
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => Promise.resolve([{ address: 'app', url: 'http://localhost:3000' }]),
      logs: async function* () {},
    };
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const events: string[] = [];

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
          onEvent: (event) => void events.push(event.kind),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => APPLIED),
        },
      );
      if (!start.ok) throw new Error('expected a started session');
      expect(start.value.endpoints).toEqual([{ address: 'app', url: 'http://localhost:3000' }]);

      let settled = false;
      void start.value.closed.then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);

      const firstStop = start.value.stop();
      const secondStop = start.value.stop();
      await firstStop;
      await secondStop;
      await start.value.closed;
      expect(settled).toBe(true);
    });

    expect(events.filter((kind) => kind === 'stopping')).toHaveLength(1);
    expect(events.filter((kind) => kind === 'stopped')).toHaveLength(1);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  }, 15_000);

  test('a detached session is ready, watches nothing, is already closed, and stopping it stops nothing', async () => {
    const app = makeAppDir('hello-dev');
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => {
        stops += 1;
        return Promise.resolve();
      },
      endpoints: () => Promise.resolve([{ address: 'app', url: 'http://localhost:3000' }]),
      logs: async function* () {},
    };
    const events: string[] = [];
    let watches = 0;

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
          detach: true,
          onEvent: (event) => void events.push(event.kind),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => APPLIED),
          watch: () => {
            watches += 1;
            throw new Error('a detached session must not watch');
          },
        },
      );
      if (!start.ok) throw new Error('expected a started session');
      expect(start.value.endpoints).toEqual([{ address: 'app', url: 'http://localhost:3000' }]);
      await start.value.closed;
      await start.value.stop();
    });

    expect(watches).toBe(0);
    expect(stops).toBe(0);
    expect(events).toEqual(['step-started', 'step-finished', 'ready']);
  }, 15_000);

  test('a host onEvent that throws cannot prevent closed from settling', async () => {
    const app = makeAppDir('hello-dev');
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };

    const result = await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
          onEvent: () => {
            throw new Error('host renderer blew up');
          },
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => APPLIED),
        },
      );
      if (!start.ok) throw new Error('expected a started session');
      await start.value.stop();
      await start.value.closed;
      return start;
    });

    expect(result.ok).toBe(true);
  }, 15_000);

  test('.prisma-composer existing as a FILE is a pipeline failure, not a rejection', async () => {
    const app = makeAppDir('hello-dev');
    fs.writeFileSync(path.join(app.dir, '.prisma-composer'), 'not a directory');
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };
    let convergeRan = false;

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            convergeRan = true;
            return APPLIED;
          }),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.ENVIRONMENT_WRITE_FAILED');
    expect(convergeRan).toBe(false);
  }, 15_000);
});

describe.skipIf(process.platform === 'win32')('log()', () => {
  test('a config the CLI would refuse is refused before the entry is loaded', async () => {
    const app = makeAppDir();
    const result = await silently(() =>
      logWithDeps(
        {
          entry: app.entryPath,
          cwd: app.dir,
          config: { value: {} as PrismaAppConfig, file: 'prisma.config.ts' },
        },
        {},
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure).toMatchObject({
      code: 'CONFIG.FIELD_INVALID',
      meta: { field: 'extensions' },
    });
  });

  test('merges every attachment into one stream and reports the running services', async () => {
    const attachments = [
      linesAttachment([{ address: 'a', url: 'http://a' }], [{ service: 'a', line: 'from-a' }]),
      linesAttachment([{ address: 'b', url: 'http://b' }], [{ service: 'b', line: 'from-b' }]),
    ];

    const result = await silently(() =>
      logWithDeps(
        { entry: 'service.ts', config: composerConfig(fakeConfig()) },
        { identity: identityFor(attachments) },
      ),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.appName).toBe('app');
    expect([...result.value.services].sort((x, y) => x.address.localeCompare(y.address))).toEqual([
      { address: 'a', url: 'http://a' },
      { address: 'b', url: 'http://b' },
    ]);
    const lines = await collect(result.value.lines);
    expect(lines).toContainEqual({ service: 'a', line: 'from-a' });
    expect(lines).toContainEqual({ service: 'b', line: 'from-b' });
  });

  test('an address filter keeps only that service', async () => {
    const attachments = [
      linesAttachment(
        [
          { address: 'a', url: 'http://a' },
          { address: 'b', url: 'http://b' },
        ],
        [
          { service: 'a', line: 'from-a' },
          { service: 'b', line: 'from-b' },
        ],
      ),
    ];

    const result = await silently(() =>
      logWithDeps(
        { entry: 'service.ts', address: 'a', config: composerConfig(fakeConfig()) },
        { identity: identityFor(attachments) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    expect(await collect(result.value.lines)).toEqual([{ service: 'a', line: 'from-a' }]);
  });

  test('an unknown address is an invalid-input failure naming the running services', async () => {
    const attachments = [linesAttachment([{ address: 'a', url: 'http://a' }], [])];

    const result = await silently(() =>
      logWithDeps(
        { entry: 'service.ts', address: 'nope', config: composerConfig(fakeConfig()) },
        { identity: identityFor(attachments) },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('LOG.ADDRESS_UNKNOWN');
    expect(result.failure.message).toBe('no service "nope" in "app" — running services: a.');
  });

  test('zero running services is a valid attached result with an already-finished stream', async () => {
    const attachments = [linesAttachment([], [])];

    const result = await silently(() =>
      logWithDeps(
        { entry: 'service.ts', config: composerConfig(fakeConfig()) },
        { identity: identityFor(attachments) },
      ),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.appName).toBe('app');
    expect(result.value.services).toEqual([]);
    expect(await collect(result.value.lines)).toEqual([]);
  });

  test('aborting the signal ends the merged iterable while a source is still live', async () => {
    const live = fakeAttachment([{ address: 'a', url: 'http://a' }], async function* (signal) {
      yield { service: 'a', line: 'one' };
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    const controller = new AbortController();

    const result = await silently(() =>
      logWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: 'service.ts',
          signal: controller.signal,
        },
        { identity: identityFor([live]) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    const seen: string[] = [];
    for await (const { line } of result.value.lines) {
      seen.push(line);
      controller.abort();
    }
    expect(seen).toEqual(['one']);
  });

  test('a transient endpoints() refusal right after a converge is retried, not a failure', async () => {
    let attempts = 0;
    const flaky: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(
            new CliStructuredError('DEV.EMULATOR_UNREACHABLE', 'connect ECONNREFUSED'),
          );
        }
        return Promise.resolve([{ address: 'a', url: 'http://a' }]);
      },
      logs: async function* () {},
    };

    const result = await silently(() =>
      logWithDeps(
        { entry: 'service.ts', config: composerConfig(fakeConfig()) },
        { identity: identityFor([flaky]) },
      ),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.services).toEqual([{ address: 'a', url: 'http://a' }]);
    expect(attempts).toBe(2);
  }, 10_000);

  test('breaking out of the merged stream returns promptly even when a source ignores the signal', async () => {
    const stubborn = fakeAttachment([{ address: 'a', url: 'http://a' }], async function* () {
      yield { service: 'a', line: 'one' };
      await new Promise<void>(() => undefined);
    });

    const result = await silently(() =>
      logWithDeps(
        { entry: 'service.ts', config: composerConfig(fakeConfig()) },
        { identity: identityFor([stubborn]) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    const seen: string[] = [];
    for await (const { line } of result.value.lines) {
      seen.push(line);
      break;
    }
    expect(seen).toEqual(['one']);
  }, 5_000);

  test('lines.return() ends the stream promptly without aborting first', async () => {
    const stubborn = fakeAttachment([{ address: 'a', url: 'http://a' }], async function* () {
      yield { service: 'a', line: 'one' };
      await new Promise<void>(() => undefined);
    });

    const result = await silently(() =>
      logWithDeps(
        { entry: 'service.ts', config: composerConfig(fakeConfig()) },
        { identity: identityFor([stubborn]) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    const iterator = result.value.lines[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ service: 'a', line: 'one' });
    expect(await iterator.return?.(undefined)).toEqual({ done: true, value: undefined });
  }, 5_000);

  test('a consumer that falls behind gets a bounded queue: oldest lines drop, a lines-dropped event says how many', async () => {
    const TOTAL = LOG_QUEUE_LIMIT * 2;
    const flood = fakeAttachment([{ address: 'a', url: 'http://a' }], async function* () {
      for (let i = 0; i < TOTAL; i += 1) yield { service: 'a', line: String(i) };
    });
    const droppedCounts: number[] = [];

    const result = await silently(() =>
      logWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: 'service.ts',
          onEvent: (event) => {
            if (event.kind === 'lines-dropped') droppedCounts.push(event.count);
          },
        },
        { identity: identityFor([flood]) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    const seen: LogLine[] = [];
    for await (const line of result.value.lines) {
      seen.push(line);
      if (seen.length === 1) {
        // Stall once so the pump floods the queue past its bound.
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const droppedTotal = droppedCounts.reduce((sum, count) => sum + count, 0);
    expect(droppedTotal).toBeGreaterThan(0);
    expect(seen.length + droppedTotal).toBe(TOTAL);
  }, 15_000);

  test('no event is delivered after the merged iterable has ended', async () => {
    let failLate: (() => void) | undefined;
    const lateFailer = fakeAttachment([{ address: 'a', url: 'http://a' }], async function* () {
      yield { service: 'a', line: 'one' };
      await new Promise<void>((_resolve, reject) => {
        failLate = () => reject(new Error('daemon went away late'));
      });
    });
    const events: string[] = [];

    const result = await silently(() =>
      logWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: 'service.ts',
          onEvent: (event) => void events.push(event.kind),
        },
        { identity: identityFor([lateFailer]) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    for await (const line of result.value.lines) {
      void line;
      break;
    }
    expect(failLate).toBeDefined();
    failLate?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([]);
  }, 5_000);

  test('a host onEvent that throws does not end the stream or reject a pump', async () => {
    const failing = fakeAttachment([{ address: 'a', url: 'http://a' }], async function* () {
      yield { service: 'a', line: 'before-crash' };
      throw new Error('daemon went away');
    });
    const healthy = linesAttachment(
      [{ address: 'b', url: 'http://b' }],
      [{ service: 'b', line: 'still-here' }],
    );

    const result = await silently(() =>
      logWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: 'service.ts',
          onEvent: () => {
            throw new Error('host renderer blew up');
          },
        },
        { identity: identityFor([failing, healthy]) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    const lines = await collect(result.value.lines);
    expect(lines).toContainEqual({ service: 'a', line: 'before-crash' });
    expect(lines).toContainEqual({ service: 'b', line: 'still-here' });
  });

  test("one stream's failure raises a stream-failed event and leaves the other streams running", async () => {
    const failing = fakeAttachment([{ address: 'a', url: 'http://a' }], async function* () {
      yield { service: 'a', line: 'before-crash' };
      throw new Error('daemon went away');
    });
    const healthy = linesAttachment(
      [{ address: 'b', url: 'http://b' }],
      [{ service: 'b', line: 'still-here' }],
    );
    const events: string[] = [];

    const result = await silently(() =>
      logWithDeps(
        {
          config: composerConfig(fakeConfig()),
          entry: 'service.ts',
          onEvent: (event) => {
            if (event.kind === 'stream-failed') events.push(event.message);
          },
        },
        { identity: identityFor([failing, healthy]) },
      ),
    );

    if (!result.ok) throw new Error('expected attached');
    const lines = await collect(result.value.lines);
    expect(lines).toContainEqual({ service: 'a', line: 'before-crash' });
    expect(lines).toContainEqual({ service: 'b', line: 'still-here' });
    expect(events).toEqual(['daemon went away']);
  });
});

describe('deploy-run reporting', () => {
  interface ReporterLog {
    readonly events: string[];
    readonly reporter: NonNullable<ExtensionDescriptor['reporter']>;
  }

  /** Records the lifecycle the operations drive, and optionally fails at one of its steps. */
  function recordingReporter(
    opts: { readonly throwOn?: 'begin' | 'attach' | 'finish'; readonly none?: boolean } = {},
  ): ReporterLog {
    const events: string[] = [];
    const fail = (step: string) => {
      if (opts.throwOn === step) throw new Error(`reporting broke at ${step}`);
    };
    return {
      events,
      reporter: {
        begin: async (input) => {
          events.push(
            `begin:${input.appName}:${input.environment}:${input.reportId ?? 'no-id'}:` +
              `${input.credentials === undefined ? 'no-credentials' : 'credentials'}`,
          );
          fail('begin');
          if (opts.none === true) return undefined;
          return {
            childEnv: () => ({ FAKE_BUILD_ID: 'bld_1' }),
            attach: async (attachInput) => {
              events.push(`attach:${attachInput.container === undefined ? 'none' : 'container'}`);
              fail('attach');
            },
            finish: async (outcome) => {
              events.push(
                outcome.ok
                  ? 'finish:ok'
                  : outcome.cancelled
                    ? 'finish:cancelled'
                    : `finish:failed:${outcome.failingStep ?? 'unnamed'}`,
              );
              fail('finish');
            },
          };
        },
      },
    };
  }

  /** The reporting wrappers warn on a broken reporter, so these do not run inside silently(). */
  const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      return await run();
    } finally {
      warnSpy.mockRestore();
    }
  };

  test('a successful deploy is begun, attached, and finished, and its build reaches the apply', async () => {
    const app = makeAppDir('reported-app');
    const log = recordingReporter();
    const requests: ConvergeRequest[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-1',
          cwd: app.dir,
          config: composerConfig(fakeConfig({ reporter: log.reporter })),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(recordingConverge(requests)),
        },
      ),
    );

    expect(result.ok).toBe(true);
    expect(log.events).toEqual([
      'begin:reported-app:ci-1:no-id:no-credentials',
      'attach:container',
      'finish:ok',
    ]);
    expect(requests[0]?.env['FAKE_BUILD_ID']).toBe('bld_1');
  });

  test('the engine credentials and the --build-id both reach begin', async () => {
    const app = makeAppDir('threaded-app');
    const log = recordingReporter({ none: true });

    await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-2',
          cwd: app.dir,
          reportId: 'bld_from_ci',
          config: composerConfig(fakeConfig({ reporter: log.reporter })),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
          credentials: { workspaceId: 'ws-1', client: {} },
        },
      ),
    );

    expect(log.events).toEqual(['begin:threaded-app:ci-2:bld_from_ci:credentials']);
  });

  test('a container failure is still reported — the session opens before containers', async () => {
    const app = makeAppDir();
    const log = recordingReporter();
    const config = fakeConfig({ reporter: log.reporter });
    const extension = config.extensions[0];
    if (extension?.container === undefined) throw new Error('fixture must declare a container');
    const refusing: PrismaAppConfig = {
      ...config,
      extensions: [
        {
          ...extension,
          container: {
            ...extension.container,
            ensure: () => Promise.reject(new Error('the platform refused to create the project')),
          },
        },
        ...config.extensions.slice(1),
      ],
    };

    const result = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-3',
          cwd: app.dir,
          config: composerConfig(refusing),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(result.ok).toBe(false);
    expect(log.events).toEqual([
      'begin:fixture-app:ci-3:no-id:no-credentials',
      'finish:failed:DEPLOY.CONTAINER_FAILED',
    ]);
  });

  test('an interrupted converge finishes the session as cancelled, not failed', async () => {
    const app = makeAppDir();
    const log = recordingReporter();

    const result = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-4',
          cwd: app.dir,
          config: composerConfig(fakeConfig({ reporter: log.reporter })),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => ({ kind: 'interrupted' })),
        },
      ),
    );

    expect(result.ok).toBe(false);
    expect(log.events.at(-1)).toBe('finish:cancelled');
  });

  test('the build report of a failed converge names the step and carries the engine cause in its message', async () => {
    const app = makeAppDir();
    const outcomes: RunOutcome[] = [];
    const config = fakeConfig({
      reporter: {
        begin: async () => ({
          childEnv: () => ({}),
          attach: async () => {},
          finish: async (outcome) => {
            outcomes.push(outcome);
          },
        }),
      },
    });

    await silently(() =>
      deployWithDeps(
        { entry: app.entryPath, environment: 'ci-6', cwd: app.dir, config: composerConfig(config) },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => ({
            kind: 'failed',
            reasons: [{ tag: 'PrismaApiError', message: '409 Conflict' }],
          })),
        },
      ),
    );

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.failingStep).toBe('DEPLOY.ENGINE_FAILED');
    expect(outcomes[0]?.errorMessage).toBe(
      'Alchemy could not deploy the app.\nPrismaApiError: 409 Conflict',
    );
  });

  test('a reporter that throws at any step never fails the deploy', async () => {
    for (const step of ['begin', 'attach', 'finish'] as const) {
      const app = makeAppDir();
      const log = recordingReporter({ throwOn: step });

      const result = await quietly(() =>
        deployWithDeps(
          {
            entry: app.entryPath,
            environment: 'ci-5',
            cwd: app.dir,
            config: composerConfig(fakeConfig({ reporter: log.reporter })),
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(applied),
          },
        ),
      );

      expect({ step, ok: result.ok }).toEqual({ step, ok: true });
    }
  });

  test('destroy is not reported', async () => {
    const app = makeAppDir();
    const log = recordingReporter();

    await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig(fakeConfig({ reporter: log.reporter })),
          entry: app.entryPath,
          environment: 'staging',
          onEvent: undefined,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(log.events).toEqual([]);
  });

  test('--report writes the outcome, on success and on failure', async () => {
    const app = makeAppDir('reported-json');
    const target = path.join(app.dir, 'out', 'run.json');

    const ok = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-6',
          cwd: app.dir,
          reportPath: target,
          config: composerConfig(fakeConfig()),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );
    expect(ok.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toMatchObject({
      version: RUN_REPORT_VERSION,
      outcome: 'succeeded',
      app: { name: 'reported-json' },
      environment: 'ci-6',
      nodes: [],
    });
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).not.toHaveProperty('failure');

    const failedTarget = path.join(app.dir, 'failed.json');
    const failed = await silently(() =>
      deployWithDeps(
        {
          entry: app.entryPath,
          environment: 'ci-7',
          cwd: app.dir,
          reportPath: failedTarget,
          config: composerConfig(
            fakeConfig({
              preflight: () => Promise.reject(new Error('STRIPE_KEY is missing')),
            }),
          ),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );
    expect(failed.ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(failedTarget, 'utf8'))).toMatchObject({
      outcome: 'failed',
      failure: { code: 'DEPLOY.PREFLIGHT_FAILED', severity: 'error', nextActions: [] },
    });
    expect(JSON.parse(fs.readFileSync(failedTarget, 'utf8'))).not.toHaveProperty('app');
  });
});

/** `devConfigWith`, with the fixture build adapter declaring a dev server and the service descriptor able (or not) to reserve. */
function devServerConfigWith(
  attachment: LocalTargetAttachment,
  opts: { readonly reserve?: boolean } = {},
): PrismaAppConfig {
  const base = devConfigWith(attachment);
  const [target] = base.extensions;
  if (target === undefined) throw new Error('unreachable');
  return {
    ...base,
    extensions: [
      {
        ...target,
        nodes: {
          'fixture/compute': {
            kind: 'service',
            provision: unused,
            serialize: unused,
            package: unused,
            deploy: unused,
            ...(opts.reserve === false ? {} : { reserve: unused }),
          },
        },
      },
      {
        id: 'fixture-build',
        nodes: {
          node: {
            kind: 'build',
            assemble: unused,
            serve: async () => ({
              cwd: '/app/web',
              argv: ({ port, host }) => ['next', 'dev', '-p', String(port), '-H', host],
              display: 'next dev',
            }),
          },
        },
      },
    ],
  };
}

describe.skipIf(process.platform === 'win32')('dev() — dev servers (ADR-0056)', () => {
  const until = async (done: () => boolean) => {
    for (let waited = 0; !done() && waited < 5_000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  test('a service with a dev server is announced before the converge, not assembled, lowered unassembled, served after resume, and its output streamed', async () => {
    const app = makeAppDir('hello-dev');
    const order: string[] = [];
    const served: { address: string; display: string; argv: readonly string[] }[] = [];
    const followed: (readonly string[] | undefined)[] = [];
    const attachment: LocalTargetAttachment = {
      startServices: async () => void order.push('startServices'),
      stopApp: () => Promise.resolve(),
      endpoints: async () => {
        order.push('endpoints');
        return [{ address: 'hello-dev.app', url: 'http://localhost:3001' }];
      },
      logs: async function* (_signal, opts) {
        followed.push(opts?.addresses);
        yield { service: 'hello-dev.app', line: '✓ Ready in 1.2s' };
      },
      serve: async ({ address, server }) => {
        order.push('serve');
        served.push({
          address,
          display: server.display,
          argv: server.argv({ port: 3001, host: '0.0.0.0' }),
        });
        return { restarted: true };
      },
    };
    const events: DevEvent[] = [];
    const lowered: LowerOptions[] = [];

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devServerConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
          onEvent: (event) => void events.push(event),
        },
        {
          runAssembler: () =>
            Promise.reject(new Error('a service with a dev server is not assembled')),
          appConvergeEntry: {
            ...appConvergeEntry(async () => {
              order.push('converge');
              return APPLIED;
            }),
            lower: (root, config, opts) => {
              lowered.push(opts);
              return lower(root, config, opts);
            },
          },
        },
      );
      if (!start.ok) throw new Error(`expected a started session: ${start.failure.message}`);
      await until(() => events.some((event) => event.kind === 'dev-server-output'));
      expect(start.value.endpoints).toEqual([
        { address: 'hello-dev.app', url: 'http://localhost:3001', devServer: 'next dev' },
      ]);
      await start.value.stop();
    });

    expect(events[0]).toEqual({
      kind: 'dev-server',
      address: 'hello-dev.app',
      command: 'next dev',
      cwd: '/app/web',
    });
    expect(order).toEqual(['converge', 'startServices', 'serve', 'endpoints']);
    expect(lowered.map((opts) => opts.unassembled)).toEqual([['hello-dev.app']]);
    expect(served).toEqual([
      {
        address: 'hello-dev.app',
        display: 'next dev',
        argv: ['next', 'dev', '-p', '3001', '-H', '0.0.0.0'],
      },
    ]);
    expect(followed).toEqual([['hello-dev.app']]);
    expect(events).toContainEqual({
      kind: 'dev-server-output',
      address: 'hello-dev.app',
      line: '✓ Ready in 1.2s',
    });
  }, 15_000);

  test('a rebuild converges and serves again; a restart is reported', async () => {
    const app = makeAppDir('hello-dev');
    let serves = 0;
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
      serve: async () => {
        serves += 1;
        return { restarted: serves > 1 };
      },
    };
    const events: DevEvent[] = [];
    let converges = 0;
    let change: () => void = () => undefined;

    await silently(async () => {
      const start = await devInThisThread(
        {
          config: composerConfig(devServerConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
          onEvent: (event) => void events.push(event),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            converges += 1;
            return APPLIED;
          }),
          watch: (targets, onChange) => {
            if (targets.some((target) => target.paths.includes(app.entryPath))) change = onChange;
            return { ready: Promise.resolve(), stop: () => undefined };
          },
        },
      );
      if (!start.ok) throw new Error(`expected a started session: ${start.failure.message}`);

      change();
      await until(() => events.some((event) => event.kind === 'dev-server-restarted'));
      await start.value.stop();
    });

    expect(converges).toBe(2);
    expect(serves).toBe(2);
    expect(events).toContainEqual({
      kind: 'dev-server-restarted',
      address: 'hello-dev.app',
      command: 'next dev',
    });
  }, 20_000);

  test('a service descriptor without reserve is DEV.DEV_SERVER_UNSUPPORTED before anything converges', async () => {
    const app = makeAppDir('hello-dev');
    let converges = 0;
    const attachment = fakeAttachment([], async function* () {});

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(
            devServerConfigWith({ ...attachment, serve: unused }, { reserve: false }),
          ),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            converges += 1;
            return APPLIED;
          }),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.DEV_SERVER_UNSUPPORTED');
    expect(result.failure.message).toBe(
      'service "hello-dev.app" runs a dev server but its descriptor (fixture-extension/fixture/compute) has no `reserve` step — update fixture-extension',
    );
    expect(converges).toBe(0);
  }, 15_000);

  test('a target whose attachment has no serve is DEV.DEV_SERVER_UNSUPPORTED before anything converges', async () => {
    const app = makeAppDir('hello-dev');
    let converges = 0;

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devServerConfigWith(fakeAttachment([], async function* () {}))),
          entry: app.entryPath,
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            converges += 1;
            return APPLIED;
          }),
        },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.DEV_SERVER_UNSUPPORTED');
    expect(result.failure.message).toBe(
      'service "hello-dev.app" runs a dev server but its target\'s local attachment has no `serve` — update fixture-extension',
    );
    expect(converges).toBe(0);
  }, 15_000);

  test('a dev server that fails to start is DEV.SERVICE_START_FAILED, and the started services are stopped again', async () => {
    const app = makeAppDir('hello-dev');
    let stops = 0;
    const attachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: async () => {
        stops += 1;
      },
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
      serve: () =>
        Promise.reject(
          new Error(
            'service "app" exited (code 1) before it accepted connections on its port 3001. A dev server must listen on the port in its PORT variable.',
          ),
        ),
    };

    const result = await silently(() =>
      devInThisThread(
        {
          config: composerConfig(devServerConfigWith(attachment)),
          entry: app.entryPath,
          cwd: app.dir,
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(async () => APPLIED) },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('DEV.SERVICE_START_FAILED');
    expect(result.failure.message).toContain(
      'A dev server must listen on the port in its PORT variable.',
    );
    expect(stops).toBe(1);
  }, 15_000);
});

const arktypeEntry = Bun.resolveSync('arktype', path.resolve(path.dirname(coreIndex), '..', '..'));

/** An app whose root declares `input: type({ GREETING: 'string' })` and forwards it to the service as `greeting`. */
function makeInputAppDir(): { dir: string; entryPath: string } {
  const app = makeAppDir('hello-input');
  fs.writeFileSync(
    app.entryPath,
    [
      `import { appRoot, service } from ${JSON.stringify(coreIndex)};`,
      `import { type } from ${JSON.stringify(arktypeEntry)};`,
      '',
      'const app = service({',
      "  name: 'app',",
      "  extension: 'fixture-extension',",
      "  type: 'fixture/compute',",
      '  inputs: {},',
      '  params: {},',
      "  input: { '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } },",
      "  build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' },",
      '});',
      '',
      "export default appRoot('hello-input', { input: type({ GREETING: 'string' }) }, ({ input, provision }) => {",
      "  provision(app, { id: 'app', input: { greeting: input.GREETING } });",
      '});',
      '',
    ].join('\n'),
  );
  return app;
}

const throwingAdapter = (message: string) => () => {
  throw new Error(message);
};

describe('the operations read the app configuration and the app secrets from the adapters', () => {
  test("deploy fills the root's input from the config adapters", async () => {
    const app = makeInputAppDir();
    const bindings: unknown[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...fakeConfig({
              preflight: async (input) => {
                bindings.push(input.graph.inputBindings[0]?.binding);
                return undefined;
              },
            }),
            config: [() => ({ GREETING: 'from-adapter' })],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(result.ok).toBe(true);
    expect(bindings).toEqual([{ greeting: 'from-adapter' }]);
  });

  test("deploy hands every extension's preflight the app configuration and the app secrets", async () => {
    const app = makeAppDir();
    const seen: unknown[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...fakeConfig({
              preflight: async (input) => {
                seen.push({ configuration: input.configuration, secrets: input.secrets });
                return undefined;
              },
            }),
            config: [() => ({ A: 'a', B: 'b' }), () => ({ B: 'later' })],
            secrets: [() => ({ S: 's' })],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      ),
    );

    expect(result.ok).toBe(true);
    expect(seen).toEqual([{ configuration: { A: 'a', B: 'later' }, secrets: { S: 's' } }]);
  });

  test('deploy hands preflight the variables assembly left out of each bundle, and succeeds with them reported', async () => {
    const app = makeAppDir('left-out');
    const seen: unknown[] = [];
    const events: DeployEvent[] = [];
    const leftOut = [{ name: 'STRIPE_KEY', file: '.env' }];
    const unset: UnsetPlatformVariable = {
      name: 'STRIPE_KEY',
      readers: [{ kind: 'left-out-file', service: 'left-out.app', file: '.env' }],
      commands: [],
    };

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(
            fakeConfig({
              preflight: async (input) => {
                seen.push(input.leftOutVariables);
                input.report?.({ checked: 1, unset: [unset] });
                return undefined;
              },
            }),
          ),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
          onEvent: (event) => events.push(event),
        },
        {
          runAssembler: async (node) => ({
            ...(await fakeAssembler(node)),
            leftOutVariables: leftOut,
          }),
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    expect(result.ok).toBe(true);
    expect(seen).toEqual([{ 'left-out.app': leftOut }]);
    expect(events).toContainEqual({ kind: 'preflight-findings', findings: { unset: [unset] } });
  });

  test('no value of an env file in a real node() build reaches an event, the result, the report or printed text', async () => {
    const app = makeAppDir('left-out');
    const pieces = ['plantedFirstLine', 'c2VjcmV0LXRhaWw', 'JBSWY3DPEHPK3PXP', 'sk-live_abc-DEF'];
    const [first, base64, base32, token] = pieces;
    const dist = path.join(app.dir, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'server.js'), '');
    fs.writeFileSync(
      path.join(dist, '.env'),
      `PRIVATE_KEY=${first}\n${base64}=="\n${base64}=,\n${base32}====\n${token}=foo\n`,
    );
    const reportPath = path.join(app.dir, 'run.json');
    const events: DeployEvent[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig(
            fakeConfig({
              preflight: async (input) => {
                const unset = Object.entries(input.leftOutVariables ?? {}).flatMap(
                  ([service, variables]) =>
                    variables.map(({ name, file }) => ({
                      name,
                      readers: [{ kind: 'left-out-file' as const, service, file }],
                      commands: [`set ${name}`],
                    })),
                );
                input.report?.({ checked: unset.length, unset });
                return undefined;
              },
            }),
          ),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
          reportPath,
          onEvent: (event) => events.push(event),
        },
        {
          runAssembler: (_node, address, cwd, report) =>
            assembleNode({
              address,
              cwd,
              configDirectory: app.dir,
              report,
              build: node({
                module: pathToFileURL(app.entryPath).href,
                dir: 'dist',
                entry: 'server.js',
              }),
            }),
          appConvergeEntry: appConvergeEntry(applied),
        },
      ),
    );

    if (!result.ok) throw result.failure;
    const findings = events.find((event) => event.kind === 'preflight-findings');
    if (findings?.kind !== 'preflight-findings') throw new Error('expected the findings event');
    const printed = unsetPlatformVariablesText(findings.findings.unset);
    expect(printed).toContain('PRIVATE_KEY');
    const outputs = [
      printed,
      JSON.stringify(events),
      JSON.stringify(result),
      fs.readFileSync(reportPath, 'utf8'),
    ];
    for (const piece of pieces) {
      for (const output of outputs) expect(output).not.toContain(piece);
    }
  });

  test('destroy reads no secrets', async () => {
    const app = makeAppDir();
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
    let convergeRan = false;

    const result = await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig({
            ...fakeConfig(),
            secrets: [throwingAdapter('destroy must not read secrets')],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            convergeRan = true;
            return APPLIED;
          }),
        },
      ),
    );

    expect(result.ok).toBe(true);
    expect(convergeRan).toBe(true);
  });

  test('an app secrets value appears in no event, result or report', async () => {
    const app = makeAppDir('fixture-app', 'S4_SENTINEL');
    const sentinel = 'never-printed-7f3a';
    const events: DeployEvent[] = [];
    const received: string[] = [];
    const reportPath = path.join(app.dir, 'run.json');

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...fakeConfig({
              preflight: async (input) => {
                const value = input.secrets['S4_SENTINEL'];
                if (value !== undefined) received.push(value);
                input.report?.({
                  checked: 2,
                  unset: [
                    {
                      ...EMAIL_API_KEY_UNSET,
                      readers: [{ kind: 'field', service: 'app', path: `config.${sentinel}` }],
                    },
                  ],
                });
                return undefined;
              },
            }),
            secrets: [() => ({ S4_SENTINEL: sentinel })],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
          reportPath,
          onEvent: (event) => events.push(event),
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      ),
    );

    expect(result.ok).toBe(true);
    expect(received).toEqual([sentinel]);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(JSON.stringify(event)).not.toContain(sentinel);
    const findings = events.find((event) => event.kind === 'preflight-findings');
    if (findings?.kind !== 'preflight-findings') throw new Error('expected the findings event');
    const block = unsetPlatformVariablesText(findings.findings.unset);
    expect(block).toContain('EMAIL_API_KEY');
    expect(block).toContain('config.[redacted]');
    expect(block).not.toContain(sentinel);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(fs.readFileSync(reportPath, 'utf8')).not.toContain(sentinel);
  });

  test('an adapter that fails stops deploy with CONFIG.ADAPTER_FAILED before any container is resolved', async () => {
    const app = makeAppDir();
    const containerCalls: ContainerCall[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...fakeConfig({}, { calls: containerCalls }),
            config: [throwingAdapter('vault down')],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      ),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('CONFIG.ADAPTER_FAILED');
    expect(containerCalls).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')(
  'the local operations and the config adapters',
  () => {
    const throwingLists = {
      config: [throwingAdapter('config must not be read')],
      secrets: [throwingAdapter('secrets must not be read')],
    };

    test('log, devUrl and devStop run no adapter', async () => {
      const app = makeAppDir('app');
      const attachment = linesAttachment([{ address: 'a', url: 'http://a' }], []);
      const recorded: LocalTargetCurrentApp = {
        app: 'app',
        addresses: ['app.app'],
        locate: async () => ({
          address: 'app.app',
          kind: 'service',
          emulator: 'running',
          url: 'http://localhost:3001',
          state: 'running',
          condition: 'running',
        }),
        stop: async () => [{ address: 'app.app', kind: 'service' }],
      };
      const base = configWith([attachment]);
      const [extension] = base.extensions;
      if (extension?.localTarget === undefined) throw new Error('the fixture has a local target');
      const localTarget = extension.localTarget;
      const config: PrismaAppConfig = {
        ...base,
        ...throwingLists,
        extensions: [
          {
            ...extension,
            localTarget: async () => ({ ...(await localTarget()), current: async () => recorded }),
          },
        ],
      };

      const log = await silently(() =>
        logWithDeps({ entry: app.entryPath, cwd: app.dir, config: composerConfig(config) }, {}),
      );
      const url = await devUrl({
        config: composerConfig(config),
        address: 'app.app',
        cwd: app.dir,
      });
      const stop = await devStop({
        config: composerConfig(config),
        entry: app.entryPath,
        cwd: app.dir,
      });

      expect(log.ok).toBe(true);
      expect(url.ok).toBe(true);
      expect(stop.ok).toBe(true);
    });

    const runningAttachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };

    test('dev hands the app configuration and the app secrets to preflight and to a dev server', async () => {
      const app = makeAppDir('hello-dev');
      const seen: { preflight?: unknown; serve?: unknown } = {};
      const serving: LocalTargetAttachment = {
        ...runningAttachment,
        serve: async ({ configuration, secrets }) => {
          seen.serve = { configuration, secrets };
          return { restarted: false };
        },
      };
      const base = devServerConfigWith(serving);
      const [extension, build] = base.extensions;
      if (extension?.localTarget === undefined || build === undefined) {
        throw new Error('the fixture has a local target and a build extension');
      }
      const localTarget = extension.localTarget;
      const config: PrismaAppConfig = {
        ...base,
        config: [() => ({ A: 'a' })],
        secrets: [() => ({ S: 's' })],
        extensions: [
          {
            ...extension,
            localTarget: async () => ({
              ...(await localTarget()),
              preflight: async (input) => {
                seen.preflight = { configuration: input.configuration, secrets: input.secrets };
                return { payload: undefined, plainVariableText: {} };
              },
            }),
          },
          build,
        ],
      };

      const result = await silently(() =>
        devInThisThread(
          { config: composerConfig(config), entry: app.entryPath, cwd: app.dir, detach: true },
          { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(async () => APPLIED) },
        ),
      );

      expect(result.ok).toBe(true);
      const expected = { configuration: { A: 'a' }, secrets: { S: 's' } };
      expect(seen).toEqual({ preflight: expected, serve: expected });
    }, 15_000);

    test('a value an adapter returns differently at a rebuild is reported, and rebuilds stop until dev restarts', async () => {
      const app = makeAppDir('hello-dev');
      const buildOutput = path.join(app.dir, 'built.txt');
      fs.writeFileSync(buildOutput, 'v1');
      const events: DevEvent[] = [];
      let converges = 0;
      let assembles = 0;
      let value = 'v1';
      const until = async (done: () => boolean) => {
        for (let waited = 0; !done() && waited < 5_000; waited += 50) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };
      const valuesChanges = () => events.filter((event) => event.kind === 'values-changed');

      await silently(async () => {
        const start = await devInThisThread(
          {
            config: composerConfig({
              ...devConfigWith(runningAttachment),
              config: [() => ({ VALUE: value })],
            }),
            entry: app.entryPath,
            cwd: app.dir,
            onEvent: (event) => void events.push(event),
          },
          {
            runAssembler: async (node: ServiceNode) => {
              assembles += 1;
              return { ...(await fakeAssembler(node)), watch: [buildOutput] };
            },
            appConvergeEntry: appConvergeEntry(async () => {
              converges += 1;
              return APPLIED;
            }),
          },
        );
        if (!start.ok) throw new Error('expected a started session');

        value = 'v2';
        fs.writeFileSync(buildOutput, 'v2');
        await until(() => valuesChanges().length >= 1);
        const assemblesAfterPause = assembles;

        fs.writeFileSync(buildOutput, 'v3');
        await new Promise((resolve) => setTimeout(resolve, 500));

        await start.value.stop();
        await start.value.closed;
        expect(assembles).toBe(assemblesAfterPause);
      });

      expect(valuesChanges()).toEqual([{ kind: 'values-changed' }]);
      expect(converges).toBe(1);
    }, 20_000);
  },
);

interface VariantNode {
  readonly id: string;
  readonly name: string;
  readonly secret: boolean;
}

interface ReadsVariant {
  readonly nodes: readonly VariantNode[];
  readonly reads: readonly { readonly field: string; readonly node: string }[];
}

// The root's body reads variant.json on every Load, so rewriting it changes what a rebuild builds.
function makeReadsAppDir(variant: ReadsVariant): {
  dir: string;
  entryPath: string;
  write: (next: ReadsVariant) => void;
} {
  const app = makeAppDir('shop');
  const variantFile = path.join(app.dir, 'variant.json');
  const write = (next: ReadsVariant) => fs.writeFileSync(variantFile, JSON.stringify(next));
  write(variant);
  fs.writeFileSync(
    app.entryPath,
    [
      "import * as fs from 'node:fs';",
      `import { appRoot, paramSource, secretSource, service, valueResource } from ${JSON.stringify(coreIndex)};`,
      '',
      'const app = service({',
      "  name: 'app',",
      "  extension: 'fixture-extension',",
      "  type: 'fixture/compute',",
      '  inputs: {},',
      '  params: {},',
      "  input: { '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } },",
      "  build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' },",
      '});',
      '',
      "export default appRoot('shop', ({ provision }) => {",
      `  const variant = JSON.parse(fs.readFileSync(${JSON.stringify(variantFile)}, 'utf8'));`,
      '  const values = {};',
      '  for (const node of variant.nodes) {',
      '    const payload = { name: node.name };',
      '    const value = node.secret',
      "      ? secretSource(payload, { label: 'the secret ' + node.name, secretsKey: node.name })",
      "      : paramSource(payload, { label: 'the variable ' + node.name });",
      '    values[node.id] = provision(',
      "      valueResource({ name: node.name.toLowerCase(), extension: 'fixture-extension', type: 'fixture/variable', props: { name: node.name, secret: node.secret }, value }),",
      '      { id: node.id },',
      '    );',
      '  }',
      '  const input = {};',
      '  for (const read of variant.reads) input[read.field] = values[read.node];',
      "  provision(app, { id: 'app', input });",
      '});',
      '',
    ].join('\n'),
  );
  return { ...app, write };
}

describe.skipIf(process.platform === 'win32')(
  'dev() and the platform variables the app reads',
  () => {
    const runningAttachment: LocalTargetAttachment = {
      startServices: () => Promise.resolve(),
      stopApp: () => Promise.resolve(),
      endpoints: () => Promise.resolve([]),
      logs: async function* () {},
    };
    const variableDescriptor = Object.assign(() => unused(), { kind: 'resource' as const });

    const configFor = (preflight: LocalTargetDescriptor['preflight']): PrismaAppConfig => {
      const base = devConfigWith(runningAttachment, [], localContainer, preflight);
      return {
        ...base,
        extensions: base.extensions.map((extension) =>
          extension.id === 'fixture-extension'
            ? {
                ...extension,
                nodes: { ...extension.nodes, 'fixture/variable': variableDescriptor },
              }
            : extension,
        ),
      };
    };

    const until = async (done: () => boolean) => {
      for (let waited = 0; !done() && waited < 5_000; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };

    const emailFrom: VariantNode = { id: 'emailFrom', name: 'EMAIL_FROM', secret: false };
    const smtpPort: VariantNode = { id: 'smtpPort', name: 'SMTP_PORT', secret: false };
    const sender: VariantNode = { id: 'sender', name: 'EMAIL_SENDER', secret: false };
    const started: ReadsVariant = {
      nodes: [emailFrom, sender],
      reads: [
        { field: 'from', node: 'emailFrom' },
        { field: 'sender', node: 'sender' },
      ],
    };

    async function rebuildWith(
      rebuilt: ReadsVariant,
      preflight: LocalTargetDescriptor['preflight'] = async () => ({
        payload: undefined,
        plainVariableText: {},
      }),
    ): Promise<{ events: DevEvent[]; converged: unknown[]; later: () => Promise<number> }> {
      const app = makeReadsAppDir(started);
      const buildOutput = path.join(app.dir, 'built.txt');
      fs.writeFileSync(buildOutput, 'v1');
      const events: DevEvent[] = [];
      const converged: unknown[] = [];
      let provided: unknown;
      let assembles = 0;
      let stop: () => Promise<void> = async () => undefined;

      await silently(async () => {
        const start = await devInThisThread(
          {
            config: composerConfig(configFor(preflight)),
            entry: app.entryPath,
            cwd: app.dir,
            onEvent: (event) => void events.push(event),
          },
          {
            runAssembler: async (node: ServiceNode) => {
              assembles += 1;
              return { ...(await fakeAssembler(node)), watch: [buildOutput] };
            },
            appConvergeEntry: {
              ...appConvergeEntry(applied),
              localTargetProviders: (resolved, containers, devDir, plainVariableText, named) => {
                provided = plainVariableText;
                return localTargetProviders(resolved, containers, devDir, plainVariableText, named);
              },
              lower: (root, config, options) => {
                converged.push({
                  appConfigurationRead: options.appConfigurationRead,
                  plainVariableText: provided,
                });
                return lower(root, config, options);
              },
            },
          },
        );
        if (!start.ok) throw new Error(`expected a started session: ${start.failure.message}`);
        stop = async () => {
          await start.value.stop();
          await start.value.closed;
        };

        app.write(rebuilt);
        fs.writeFileSync(buildOutput, 'v2');
        await until(
          () =>
            converged.length >= 2 || events.some((event) => event.kind === 'value-reads-changed'),
        );
      });

      const later = async () => {
        const before = assembles;
        fs.writeFileSync(buildOutput, 'v3');
        await new Promise((resolve) => setTimeout(resolve, 500));
        await stop();
        return assembles - before;
      };
      return { events, converged, later };
    }

    const readsChanges = (events: readonly DevEvent[]) =>
      events.filter((event) => event.kind === 'value-reads-changed');

    test('the local providers get the texts the start-time preflight found, on the first converge and on a rebuild', async () => {
      let preflights = 0;
      const { converged, events, later } = await rebuildWith(started, async () => {
        preflights += 1;
        return {
          payload: undefined,
          plainVariableText: { EMAIL_FROM: `shop-${preflights}@x.dev` },
        };
      });
      await later();

      expect(readsChanges(events)).toEqual([]);
      expect(preflights).toBe(1);
      expect(converged.length).toBeGreaterThanOrEqual(2);
      for (const lowered of converged) {
        expect(lowered).toMatchObject({
          appConfigurationRead: { rootInput: [] },
          plainVariableText: { EMAIL_FROM: 'shop-1@x.dev' },
        });
      }
    }, 20_000);

    test('a plain platform variable text that holds the value of a known secret stops dev with CONFIG.SECRET_AS_PLAIN_VALUE, before any converge', async () => {
      let converged = false;
      const app = makeReadsAppDir({
        nodes: [emailFrom, { id: 'credential', name: 'EMAIL_CREDENTIAL', secret: true }],
        reads: [
          { field: 'from', node: 'emailFrom' },
          { field: 'credential', node: 'credential' },
        ],
      });

      const result = await silently(() =>
        devInThisThread(
          {
            config: composerConfig({
              ...configFor(async () => ({
                payload: undefined,
                plainVariableText: { EMAIL_FROM: 'from <cred-secret-77>' },
              })),
              secrets: [() => ({ EMAIL_CREDENTIAL: 'cred-secret-77' })],
            }),
            entry: app.entryPath,
            cwd: app.dir,
            detach: true,
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(async () => {
              converged = true;
              return APPLIED;
            }),
          },
        ),
      );

      if (result.ok) throw new Error('expected dev to fail');
      expect(result.failure.code).toBe('CONFIG.SECRET_AS_PLAIN_VALUE');
      expect(result.failure.message).toBe(
        'The platform variable "EMAIL_FROM", which prisma dev read from the `config` adapters, holds the value of the platform secret "EMAIL_CREDENTIAL". prisma dev hands every plain value to the local services as plain configuration, and never hands a secret that way.',
      );
      expect(converged).toBe(false);
      expect(JSON.stringify(result.failure)).not.toContain('cred-secret-77');
    }, 15_000);

    const pausedCases: readonly [
      string,
      ReadsVariant,
      Omit<Extract<DevEvent, { kind: 'value-reads-changed' }>, 'kind'>,
    ][] = [
      [
        'an added read',
        {
          nodes: [emailFrom, sender, smtpPort],
          reads: [...started.reads, { field: 'port', node: 'smtpPort' }],
        },
        { added: ['shop.smtpPort'], removed: [], changed: [] },
      ],
      [
        'a plain node changed to a secret under the same id',
        { nodes: [emailFrom, { ...sender, secret: true }], reads: started.reads },
        { added: [], removed: [], changed: ['shop.sender'] },
      ],
    ];

    for (const [what, rebuilt, change] of pausedCases) {
      test(`${what} does not converge, is reported once, and pauses rebuilds until dev restarts`, async () => {
        const { events, converged, later } = await rebuildWith(rebuilt);
        const assemblesAfterPause = await later();

        expect(readsChanges(events)).toEqual([{ kind: 'value-reads-changed', ...change }]);
        expect(converged).toHaveLength(1);
        expect(assemblesAfterPause).toBe(0);
      }, 20_000);
    }

    test('reordering two provision() calls and their reads changes nothing, and the rebuild converges', async () => {
      const { events, converged, later } = await rebuildWith({
        nodes: [sender, emailFrom],
        reads: [
          { field: 'sender', node: 'sender' },
          { field: 'from', node: 'emailFrom' },
        ],
      });
      await later();

      expect(readsChanges(events)).toEqual([]);
      expect(converged.length).toBeGreaterThanOrEqual(2);
    }, 20_000);
  },
);

function makeSecondProcessAppDir(
  secretsKey = 'S13_SECRET',
  secretAt: 'binding' | 'unbound node' = 'binding',
): { dir: string; entryPath: string } {
  const app = makeAppDir('hello-second');
  const key = `secret(${JSON.stringify(secretsKey)})`;
  const provisionSecret =
    secretAt === 'binding'
      ? []
      : [
          `  provision(valueResource({ name: 'secretNode', extension: 'fixture-extension', type: 'fixture/variable', value: ${key} }));`,
        ];
  fs.writeFileSync(
    app.entryPath,
    [
      `import { appRoot, secretSource, service, valueResource } from ${JSON.stringify(coreIndex)};`,
      `import { type } from ${JSON.stringify(arktypeEntry)};`,
      '',
      'const secret = (key) => secretSource({ key }, { label: "secret(\'" + key + "\')", secretsKey: key });',
      '',
      'const app = service({',
      "  name: 'app',",
      "  extension: 'fixture-extension',",
      "  type: 'fixture/compute',",
      '  inputs: {},',
      '  params: {},',
      "  input: { '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } },",
      "  build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' },",
      '});',
      '',
      "export default appRoot('hello-second', { input: type({ GREETING: 'string' }) }, ({ input, provision }) => {",
      '  provision(app, {',
      "    id: 'app',",
      secretAt === 'binding'
        ? `    input: { greeting: input.GREETING, key: ${key} },`
        : '    input: { greeting: input.GREETING },',
      '  });',
      ...provisionSecret,
      '});',
      '',
    ].join('\n'),
  );
  return app;
}

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full);
    return entry.isFile() ? [full] : [];
  });
}

/** The service node at `address` in `graph`, for a report hook a test calls itself. */
function serviceNodeAt(graph: Graph | undefined, address: string): ServiceNode {
  const node = graph?.nodes.find((candidate) => candidate.id === address)?.node;
  if (node?.kind !== 'service') throw new Error(`no service at ${address}`);
  return node;
}

describe('lower() takes what the first Load read', () => {
  const values = () => ({
    GREETING: 'hello',
    APP_ORIGIN: 'https://origin.example',
    UNUSED: 'x',
  });

  test('deploy hands lower() only what Load read from the app configuration, and writes no app configuration file', async () => {
    const app = makeSecondProcessAppDir();
    const lowered: LowerOptions[] = [];
    let writtenDuringConverge: string[] | undefined;

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({ ...fakeConfig(), config: [values] }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: {
            ...appConvergeEntry(applied),
            lower: (root, config, options) => {
              lowered.push(options);
              return lower(root, config, options);
            },
            converge: async () => {
              writtenDuringConverge = filesUnder(app.dir).filter((file) =>
                path.basename(file).startsWith('app-configuration'),
              );
              return APPLIED;
            },
          },
        },
      ),
    );

    if (!result.ok) throw result.failure;
    expect(lowered.map((options) => options.appConfigurationRead)).toEqual([
      { rootInput: [{ path: ['GREETING'], value: 'hello' }] },
    ]);
    expect(writtenDuringConverge).toEqual([]);
  });

  test('destroy hands lower() only what Load read from the app configuration, writes no file, and reads no secrets', async () => {
    const app = makeSecondProcessAppDir();
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
    const lowered: LowerOptions[] = [];
    const before = filesUnder(app.dir);
    let writtenDuringConverge: string[] | undefined;

    const result = await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig({
            ...fakeConfig(),
            config: [values],
            secrets: [throwingAdapter('destroy must not read secrets')],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: {
            ...appConvergeEntry(applied),
            lower: (root, config, options) => {
              lowered.push(options);
              return lower(root, config, options);
            },
            converge: async () => {
              writtenDuringConverge = filesUnder(app.dir).filter((file) => !before.includes(file));
              return APPLIED;
            },
          },
        },
      ),
    );

    if (!result.ok) throw result.failure;
    expect(lowered.map((options) => options.appConfigurationRead)).toEqual([
      { rootInput: [{ path: ['GREETING'], value: 'hello' }] },
    ]);
    expect(writtenDuringConverge).toEqual([]);
    expect(filesUnder(app.dir).filter((file) => !before.includes(file))).toEqual([]);
  });

  const secretText = ['plain', 'SECRET', '91'].join('-');
  const holdingTheSecret = () => ({ ...values(), GREETING: secretText });
  const theSecret = () => ({ S13_SECRET: secretText });

  test('deploy refuses a root input field holding the text under a secrets key, before creating anything or running the converge', async () => {
    const app = makeSecondProcessAppDir();
    const containerCalls: ContainerCall[] = [];
    let converged = false;

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...fakeConfig({}, { calls: containerCalls }),
            config: [holdingTheSecret],
            secrets: [theSecret],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: {
            localTargetProviders,
            devState,
            lower: () => {
              throw new Error('lower() must not run');
            },
            converge: async () => {
              converged = true;
              return APPLIED;
            },
          },
        },
      ),
    );

    if (result.ok) throw new Error('the deploy should fail');
    expect(result.failure.code).toBe('CONFIG.SECRET_AS_PLAIN_VALUE');
    expect(result.failure.message).toBe(
      'Root input field input.GREETING holds the value of the platform secret "S13_SECRET". A deploy sends every plain value Load read to the platform as plain configuration, and never sends a secret that way.',
    );
    expect(JSON.stringify(result.failure.toEnvelope())).not.toContain('SECRET-91');
    expect(containerCalls).toEqual([]);
    expect(converged).toBe(false);
  });

  test('destroy lowers a root input field holding a secret the `config` adapters also hold, since it sends no plain value anywhere', async () => {
    const app = makeSecondProcessAppDir();
    fs.mkdirSync(path.join(app.dir, '.alchemy'), { recursive: true });
    fs.writeFileSync(path.join(app.dir, '.alchemy', 'state.json'), '{}');
    let converged = false;

    const result = await silently(() =>
      destroyWithDeps(
        {
          config: composerConfig({
            ...fakeConfig(),
            config: [() => ({ ...holdingTheSecret(), ...theSecret() })],
            secrets: [throwingAdapter('destroy must not read secrets')],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: appConvergeEntry(async () => {
            converged = true;
            return APPLIED;
          }),
        },
      ),
    );

    if (!result.ok) throw result.failure;
    expect(converged).toBe(true);
  });

  test.skipIf(process.platform === 'win32')(
    'dev refuses a root input field holding the text under a secrets key, before writing any file or converging',
    async () => {
      const app = makeSecondProcessAppDir();
      const attachment: LocalTargetAttachment = {
        startServices: () => Promise.resolve(),
        stopApp: () => Promise.resolve(),
        endpoints: () => Promise.resolve([]),
        logs: async function* () {},
      };
      let started = false;

      const result = await silently(() =>
        devInThisThread(
          {
            config: composerConfig({
              ...devConfigWith(attachment),
              config: [holdingTheSecret],
              secrets: [theSecret],
            }),
            entry: app.entryPath,
            cwd: app.dir,
            detach: true,
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(async () => {
              started = true;
              return APPLIED;
            }),
          },
        ),
      );

      if (result.ok) throw new Error('dev should fail');
      expect(result.failure.code).toBe('CONFIG.SECRET_AS_PLAIN_VALUE');
      expect(result.failure.message).toBe(
        'Root input field input.GREETING holds the value of the platform secret "S13_SECRET". prisma dev hands every plain value to the local services as plain configuration, and never hands a secret that way.',
      );
      expect(JSON.stringify(result.failure.toEnvelope())).not.toContain('SECRET-91');
      expect(started).toBe(false);
      expect(
        filesUnder(app.dir).filter((file) => path.basename(file).startsWith('app-configuration')),
      ).toEqual([]);
      expect(fs.existsSync(path.join(app.dir, '.prisma-composer', 'dev', 'dev'))).toBe(false);
    },
    15_000,
  );

  test('a known limit: an adapter failure before Load is not redacted by a value only a secret source names', async () => {
    const app = makeSecondProcessAppDir();

    const result = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...fakeConfig(),
            config: [throwingAdapter('bad zz-named-later-91')],
            secrets: [() => ({ S13_SECRET: 'zz-named-later-91' })],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      ),
    );

    if (result.ok) throw new Error('the deploy should fail');
    expect(result.failure.code).toBe('CONFIG.ADAPTER_FAILED');
    expect(JSON.stringify(result.failure.toEnvelope())).toContain('zz-named-later-91');
  });

  test.skipIf(process.platform === 'win32')(
    'dev hands lower() what Load read and the local providers the named secrets in memory, and writes no app configuration file',
    async () => {
      const app = makeSecondProcessAppDir();
      const attachment: LocalTargetAttachment = {
        startServices: () => Promise.resolve(),
        stopApp: () => Promise.resolve(),
        endpoints: () => Promise.resolve([]),
        logs: async function* () {},
      };
      const lowered: LowerOptions[] = [];
      const provided: { plainVariableText: unknown; namedSecrets: unknown }[] = [];
      let writtenDuringConverge: string[] | undefined;

      const result = await silently(() =>
        devInThisThread(
          {
            config: composerConfig({
              ...devConfigWith(attachment),
              config: [values],
              secrets: [() => ({ S13_SECRET: 'dev-secret-value', OTHER: 'not-named' })],
            }),
            entry: app.entryPath,
            cwd: app.dir,
            detach: true,
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: {
              ...appConvergeEntry(async () => {
                writtenDuringConverge = filesUnder(app.dir).filter(
                  (file) =>
                    path.basename(file).startsWith('app-configuration') ||
                    fs.readFileSync(file, 'utf8').includes('dev-secret-value'),
                );
                return APPLIED;
              }),
              lower: (root, config, options) => {
                lowered.push(options);
                return lower(root, config, options);
              },
              localTargetProviders: (resolved, containers, devDir, plainVariableText, named) => {
                provided.push({ plainVariableText, namedSecrets: named });
                return localTargetProviders(resolved, containers, devDir, plainVariableText, named);
              },
            },
          },
        ),
      );

      if (!result.ok) throw result.failure;
      expect(lowered.map((options) => options.appConfigurationRead)).toEqual([
        { rootInput: [{ path: ['GREETING'], value: 'hello' }] },
      ]);
      expect(provided).toEqual([
        { plainVariableText: {}, namedSecrets: { S13_SECRET: 'dev-secret-value' } },
      ]);
      expect(writtenDuringConverge).toEqual([]);
    },
    15_000,
  );
});

describe('no known secret is printed', () => {
  const SENTINEL = 'e2e-SENTINEL-5f2a';

  test("no known secret reaches the deploy's events, summary, report or errors, and the deploy writes no file", async () => {
    const app = makeSecondProcessAppDir();
    const runOnce = async (outcome: ConvergeOutcome, reportPath: string) => {
      const events: DeployEvent[] = [];
      let graph: Graph | undefined;
      let lowered: LowerOptions | undefined;
      let written: string[] = [];
      const result = await silently(() =>
        deployWithDeps(
          {
            config: composerConfig({
              ...fakeConfig({
                preflight: async (input) => {
                  graph = input.graph;
                  return undefined;
                },
              }),
              config: [
                () => ({ GREETING: 'hello', APP_ORIGIN: 'https://origin.example', UNUSED: 'x' }),
              ],
              secrets: [() => ({ S13_SECRET: SENTINEL })],
            }),
            entry: app.entryPath,
            environment: 'staging',
            cwd: app.dir,
            reportPath,
            onEvent: (event) => void events.push(event),
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: {
              ...appConvergeEntry(applied),
              lower: (root, config, options) => {
                lowered = options;
                return lower(root, config, options);
              },
              converge: async (request) => {
                request.onEvent?.({ kind: 'log', severity: 'info', text: `${SENTINEL} and more` });
                lowered?.report?.({
                  app: 'hello-second',
                  nodes: [
                    {
                      address: 'hello-second.app',
                      node: serviceNodeAt(graph, 'hello-second.app'),
                      entities: [
                        { kind: 'compute-service', id: 'svc', details: { note: SENTINEL } },
                      ],
                    },
                  ],
                  findings: { unset: [] },
                });
                written = filesUnder(app.dir).filter((file) =>
                  /^(app-configuration|alchemy\.run)/.test(path.basename(file)),
                );
                return outcome;
              },
            },
          },
        ),
      );
      return { result, events, written, report: fs.readFileSync(reportPath, 'utf8') };
    };

    const succeeded = await runOnce(APPLIED, path.join(app.dir, 'succeeded.json'));
    const failed = await runOnce(
      { kind: 'failed', reasons: [{ tag: 'Error', message: `error: rejected ${SENTINEL}` }] },
      path.join(app.dir, 'failed.json'),
    );

    if (!succeeded.result.ok) throw succeeded.result.failure;
    if (failed.result.ok) throw new Error('the second deploy should fail');
    const texts = [
      ...[succeeded, failed].flatMap(({ events, report }) => [JSON.stringify(events), report]),
      JSON.stringify(succeeded.result.value.summary),
      JSON.stringify(failed.result.failure.toEnvelope()),
      String(failed.result.failure.meta?.['engineCause']),
    ];
    for (const text of texts) expect(text).not.toContain('SENTINEL');
    expect(succeeded.result.value.summary?.nodes[0]?.entities[0]?.details).toEqual({
      note: '[redacted]',
    });
    for (const { events, written } of [succeeded, failed]) {
      expect(events).toContainEqual({
        kind: 'message',
        severity: 'info',
        text: '[redacted] and more',
      });
      expect(written).toEqual([]);
    }
  }, 15_000);

  test.each([
    ['a secret source in a binding names it', 'binding'],
    ['a secret value resource no binding reads names it', 'unbound node'],
  ] as const)(
    'with the default lists, a secret known only because %s reaches no event, report, reporter or error',
    async (_, secretAt) => {
      const sentinel = 'default-SENTINEL-7c1e';
      const app = makeSecondProcessAppDir('MAILER_X', secretAt);
      const finished: string[] = [];
      const events: DeployEvent[] = [];
      const reporter: NonNullable<ExtensionDescriptor['reporter']> = {
        begin: async () => ({
          childEnv: () => ({}),
          attach: async () => {},
          finish: async (outcome) => void finished.push(JSON.stringify(outcome)),
        }),
      };
      const names = ['GREETING', 'APP_ORIGIN', 'MAILER_X'] as const;
      const previous = names.map((name) => process.env[name]);
      Object.assign(process.env, {
        GREETING: 'hello',
        APP_ORIGIN: 'https://origin.example',
        MAILER_X: sentinel,
      });
      const reportPath = path.join(app.dir, 'report.json');
      let result: Awaited<ReturnType<typeof deployWithDeps>>;
      try {
        result = await silently(() =>
          deployWithDeps(
            {
              config: composerConfig(fakeConfig({ reporter })),
              entry: app.entryPath,
              environment: 'staging',
              cwd: app.dir,
              reportPath,
              onEvent: (event) => void events.push(event),
            },
            {
              runAssembler: fakeAssembler,
              appConvergeEntry: appConvergeEntry(async (request) => {
                request.onEvent?.({ kind: 'log', severity: 'info', text: `printed ${sentinel}` });
                return {
                  kind: 'failed',
                  reasons: [{ tag: 'Error', message: `error: rejected ${sentinel}` }],
                };
              }),
            },
          ),
        );
      } finally {
        names.forEach((name, index) => {
          const value = previous[index];
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        });
      }

      if (result.ok) throw new Error('the deploy should fail');
      expect(finished).toHaveLength(1);
      const texts = [
        JSON.stringify(events),
        fs.readFileSync(reportPath, 'utf8'),
        ...finished,
        JSON.stringify(result.failure.toEnvelope()),
        String(result.failure.meta?.['engineCause']),
      ];
      for (const text of texts) expect(text).not.toContain('SENTINEL');
      expect(events).toContainEqual({
        kind: 'message',
        severity: 'info',
        text: 'printed [redacted]',
      });
    },
    15_000,
  );

  test('with dotenv() and environmentVariables() in both lists, only the value a secret source names is redacted', async () => {
    const app = makeAppDir('hello-email');
    fs.writeFileSync(
      app.entryPath,
      [
        `import { appRoot, secretSource, service } from ${JSON.stringify(coreIndex)};`,
        `import { type } from ${JSON.stringify(arktypeEntry)};`,
        '',
        'const app = service({',
        "  name: 'app',",
        "  extension: 'fixture-extension',",
        "  type: 'fixture/compute',",
        '  inputs: {},',
        '  params: {},',
        "  input: { '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } },",
        "  build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' },",
        '});',
        '',
        "export default appRoot('hello-email', { input: type({ EMAIL_DELIVERY_MODE: 'string', EMAIL_FROM: 'string' }) }, ({ input, provision }) => {",
        '  provision(app, {',
        "    id: 'app',",
        '    input: {',
        '      mode: input.EMAIL_DELIVERY_MODE,',
        '      from: input.EMAIL_FROM,',
        "      credential: secretSource({ key: 'EMAIL_DELIVERY_CREDENTIAL' }, { label: \"secret('EMAIL_DELIVERY_CREDENTIAL')\", secretsKey: 'EMAIL_DELIVERY_CREDENTIAL' }),",
        '    },',
        '  });',
        '});',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(app.dir, '.env'),
      'EMAIL_DELIVERY_MODE=none\nEMAIL_FROM=dev@example.com\nEMAIL_DELIVERY_CREDENTIAL=sk_test_abc123\n',
    );
    const printed = 'mode none from dev@example.com key sk_test_abc123';
    const events: DeployEvent[] = [];
    const lowered: LowerOptions[] = [];

    const result = await silently(() =>
      deployWithDeps(
        {
          config: {
            value: {
              ...fakeConfig(),
              config: [dotenv(), environmentVariables()],
              secrets: [dotenv(), environmentVariables()],
            },
            file: path.join(app.dir, 'prisma.config.ts'),
          },
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
          onEvent: (event) => void events.push(event),
        },
        {
          runAssembler: fakeAssembler,
          appConvergeEntry: {
            ...appConvergeEntry(applied),
            lower: (root, config, options) => {
              lowered.push(options);
              return lower(root, config, options);
            },
            converge: async (request) => {
              request.onEvent?.({ kind: 'log', severity: 'info', text: printed });
              return { kind: 'failed', reasons: [{ tag: 'Error', message: printed }] };
            },
          },
        },
      ),
    );

    if (result.ok) throw new Error('the deploy should fail');
    expect(result.failure.code).toBe('DEPLOY.ENGINE_FAILED');
    expect(lowered[0]?.appConfigurationRead?.rootInput).toEqual([
      { path: ['EMAIL_DELIVERY_MODE'], value: 'none' },
      { path: ['EMAIL_FROM'], value: 'dev@example.com' },
    ]);
    expect(JSON.stringify(lowered[0]?.appConfigurationRead)).not.toContain('sk_test_abc123');
    expect(events).toContainEqual({
      kind: 'message',
      severity: 'info',
      text: 'mode none from dev@example.com key [redacted]',
    });
    expect(result.failure.meta?.['engineCause']).toBe(
      'mode none from dev@example.com key [redacted]',
    );
  }, 15_000);

  test('a thrown string holding a known secret is redacted before it is rethrown or sent to a reporter', async () => {
    const app = makeAppDir('fixture-app', 'TOKEN_X');
    const finished: string[] = [];
    const reporter: NonNullable<ExtensionDescriptor['reporter']> = {
      begin: async () => ({
        childEnv: () => ({}),
        attach: async () => {},
        finish: async (outcome) => void finished.push(JSON.stringify(outcome)),
      }),
    };

    const config = fakeConfig({ reporter });
    const extension = config.extensions[0];
    if (extension === undefined) throw new Error('unreachable');
    const brokenContainer: ContainerDescriptor = {
      ...fakeContainerDescriptor(),
      ensure: async (input) => ({
        input,
        get alchemyStage(): string {
          throw 'failed with thrown-SENTINEL-3';
        },
        serialize: () => JSON.stringify({ input }),
      }),
    };

    const thrown = await silently(() =>
      deployWithDeps(
        {
          config: composerConfig({
            ...config,
            extensions: [
              { ...extension, container: brokenContainer },
              ...config.extensions.slice(1),
            ],
            secrets: [() => ({ TOKEN_X: 'thrown-SENTINEL-3' })],
          }),
          entry: app.entryPath,
          environment: 'staging',
          cwd: app.dir,
        },
        { runAssembler: fakeAssembler, appConvergeEntry: appConvergeEntry(applied) },
      ),
    ).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toBe('Error: failed with [redacted]');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toContain('failed with [redacted]');
    expect(finished.join('')).not.toContain('SENTINEL');
  });

  test.skipIf(process.platform === 'win32')(
    "no known secret reaches a dev converge's log lines, its failure reasons or dev's error",
    async () => {
      const app = makeAppDir('hello-dev', 'DEV_TOKEN');
      const attachment: LocalTargetAttachment = {
        startServices: () => Promise.resolve(),
        stopApp: () => Promise.resolve(),
        endpoints: () => Promise.resolve([]),
        logs: async function* () {},
      };
      const events: DevEvent[] = [];

      const result = await silently(() =>
        devInThisThread(
          {
            config: composerConfig({
              ...devConfigWith(attachment),
              secrets: [() => ({ DEV_TOKEN: 'dev-SENTINEL-73' })],
            }),
            entry: app.entryPath,
            cwd: app.dir,
            detach: true,
            onEvent: (event) => void events.push(event),
          },
          {
            runAssembler: fakeAssembler,
            appConvergeEntry: appConvergeEntry(async (request) => {
              request.onEvent?.({ kind: 'log', severity: 'info', text: 'key dev-SENTINEL-73' });
              return {
                kind: 'failed',
                reasons: [{ tag: 'Error', message: 'bad dev-SENTINEL-73' }],
              };
            }),
          },
        ),
      );

      if (result.ok) throw new Error('dev should fail');
      expect(result.failure.code).toBe('DEV.CONVERGE_FAILED');
      expect(events).toContainEqual({ kind: 'message', severity: 'info', text: 'key [redacted]' });
      expect(JSON.stringify(events)).not.toContain('SENTINEL');
      expect(JSON.stringify(result.failure.toEnvelope())).not.toContain('SENTINEL');
      expect(JSON.stringify(result.failure.meta)).toContain('bad [redacted]');
    },
    15_000,
  );

  test.skipIf(process.platform === 'win32')(
    "a dev event's message is redacted",
    async () => {
      const app = makeAppDir('hello-dev', 'DEV_TOKEN');
      const attachment: LocalTargetAttachment = {
        startServices: () => Promise.resolve(),
        stopApp: () => Promise.resolve(),
        endpoints: () => Promise.resolve([]),
        logs: async function* () {
          yield { service: 'hello-dev.app', line: 'key dev-SENTINEL-51' };
        },
        serve: async () => ({ restarted: false }),
      };
      const events: DevEvent[] = [];

      await silently(async () => {
        const start = await devInThisThread(
          {
            config: composerConfig({
              ...devServerConfigWith(attachment),
              secrets: [() => ({ DEV_TOKEN: 'dev-SENTINEL-51' })],
            }),
            entry: app.entryPath,
            cwd: app.dir,
            onEvent: (event) => void events.push(event),
          },
          {
            runAssembler: () =>
              Promise.reject(new Error('a service with a dev server is not assembled')),
            appConvergeEntry: appConvergeEntry(applied),
          },
        );
        if (!start.ok) throw new Error(`expected a started session: ${start.failure.message}`);
        for (let tries = 0; tries < 100; tries++) {
          if (events.some((event) => event.kind === 'dev-server-output')) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await start.value.stop();
      });

      expect(events).toContainEqual({
        kind: 'dev-server-output',
        address: 'hello-dev.app',
        line: 'key [redacted]',
      });
      expect(JSON.stringify(events)).not.toContain('SENTINEL');
    },
    15_000,
  );
});
