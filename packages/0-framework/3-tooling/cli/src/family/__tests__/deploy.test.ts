/**
 * `deploy` driven end to end through the engine — real grammar, real
 * argument validation, the real credential check, the real settlement rules —
 * with the published operations double standing in for alchemy.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CallerCredentials,
  ContainerDescriptor,
  LocateContainerInput,
  PreflightFindings,
  PrismaAppConfig,
} from '@internal/core/config';
import { lower } from '@internal/core/deploy';
import { devState, localTargetProviders } from '@internal/core/local-target';
import { CliStructuredError } from '@internal/foundation/errors';
import { notOk, ok } from '@internal/foundation/result';
import type { NextAction } from '@prisma/cli-engine/protocol';
import type { TestCli } from '@prisma/cli-engine/testing';
import { createTestCli, mintTestJwt } from '@prisma/cli-engine/testing';
import * as Layer from 'effect/Layer';
import { DeployFailure, deployWithDeps } from '../../operations/deploy.ts';
import { createOperationsDouble, type OperationsDouble } from '../../testing/operations-double.ts';
import { reportingConvergeEntry } from '../../testing/reporting-converge-entry.ts';
import { createComposerFamily } from '../family.ts';
import { validComposerSection } from './fixtures/composer-section.ts';
import { mountAsHost } from './host-mount.ts';

type Fixtures = Parameters<typeof createOperationsDouble>[0];

const CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-family-')));

/** A credential that is signed in and nowhere near expiry. */
function activeCredential(workspaceId = 'ws_1') {
  return {
    token: mintTestJwt({
      sub: 'user_1',
      workspace_id: workspaceId,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
    refreshToken: undefined,
    expiresAt: new Date(Date.now() + 3_600_000),
  };
}

interface Harness {
  readonly cli: TestCli;
  readonly double: OperationsDouble;
}

/** Composer's family mounted at the top level of a test CLI, as the `prisma` host mounts it. */
function composerCli(
  spec: {
    readonly fixtures?: Fixtures;
    /** How the run is signed in: a service token in the environment (the default), a `prisma login` session, or not at all. */
    readonly signedIn?: 'environment' | 'session' | 'both' | false;
  } = {},
): Harness {
  const double = createOperationsDouble(spec.fixtures ?? {});
  const family = createComposerFamily({ operations: double.operations });
  const cli = createTestCli({
    commandFamilies: [family],
    ...mountAsHost(family),
    config: { deploy: validComposerSection() },
    ...(spec.signedIn === false
      ? {}
      : spec.signedIn === 'session'
        ? { credential: activeCredential() }
        : spec.signedIn === 'both'
          ? {
              credential: activeCredential('ws_session'),
              environmentCredential: activeCredential('ws_env'),
            }
          : { environmentCredential: activeCredential() }),
  });
  return { cli, double };
}

/** Human-rendered output is what a user in a terminal sees; the framing is the json mode's business. */
const AS_TTY = { isTty: { stdout: true, stderr: true }, cwd: CWD } as const;

/** A real terminal gets styled output; the assertions here are about the words, not the escape codes. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (text: string): string => text.replace(ANSI, '');

describe('argument validation', () => {
  test('a leftover positional entry is refused by the grammar and never reaches the handler', async () => {
    for (const command of ['deploy', 'dev']) {
      const { cli, double } = composerCli();
      const result = await cli.run([command, 'module.ts'], AS_TTY);

      expect(result.exitCode).toBe(2);
      expect(plain(result.stderr)).toContain(
        '[CLI.INVALID_ARGUMENTS] Too many arguments, expected 0 but encountered "module.ts"',
      );
      expect(double.calls.deploy).toEqual([]);
      expect(double.calls.dev).toEqual([]);
    }
  });

  test('deploy without --entry leaves the entry to the config', async () => {
    const { cli, double } = composerCli();
    const result = await cli.run(['deploy'], AS_TTY);

    expect(result.exitCode).toBe(0);
    expect(double.calls.deploy[0]?.entry).toBeUndefined();
  });

  test('an unknown flag is refused, naming the flag', async () => {
    const { cli, double } = composerCli();
    const result = await cli.run(['deploy', '--entry', 'src/service.ts', '--nope'], AS_TTY);

    expect(result.exitCode).toBe(2);
    expect(plain(result.stderr)).toContain('CLI.INVALID_ARGUMENTS');
    expect(plain(result.stderr)).toContain('--nope');
    expect(double.calls.deploy).toEqual([]);
  });

  /**
   * `deploy --production` used to parse and then always fail with "only valid
   * with destroy", so no invocation using it could ever have succeeded. It is
   * not deploy's flag any more, and the grammar says so.
   */
  test('deploy has no --production flag at all', async () => {
    const { cli } = composerCli();
    const result = await cli.run(['deploy', '--entry', 'src/service.ts', '--production'], AS_TTY);

    expect(result.exitCode).toBe(2);
    expect(plain(result.stderr)).toContain('--production');
  });

  test('without --environment, deploy targets production', async () => {
    const { cli, double } = composerCli();
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(result.exitCode).toBe(0);
    expect(double.calls.deploy[0]?.environment).toBe('production');
  });

  test('--stage is retired: the run fails with CLI.COMMAND_MOVED naming --environment', async () => {
    const { cli, double } = composerCli();
    const result = await cli.run(
      ['deploy', '--entry', 'src/service.ts', '--stage', 'staging', '--json'],
      AS_TTY,
    );

    expect(result.exitCode).toBe(2);
    const envelope = result.envelope;
    if (envelope === undefined || envelope.ok) throw new Error('expected an errored result');
    expect(envelope.error.code).toBe('CLI.COMMAND_MOVED');
    expect(envelope.error.summary).toBe('`--stage` on `deploy` has been replaced');
    expect(envelope.error.why).toBe('A place the app runs is now called an environment.');
    const nextActions: NextAction[] = [
      {
        kind: 'run-command',
        label: 'Use the replacement',
        command: 'prisma-test deploy --environment <name>',
      },
    ];
    expect(envelope.nextActions).toEqual(nextActions);
    expect(envelope.error.nextActions).toEqual(nextActions);
    expect(double.calls.deploy).toEqual([]);
  });

  test('deploy passes entry, --name and --environment through to the operation verbatim', async () => {
    const { cli, double } = composerCli();
    const result = await cli.run(
      ['deploy', '--entry', 'src/service.ts', '--name', 'shop', '--environment', 'feat-auth'],
      AS_TTY,
    );

    expect(result.exitCode).toBe(0);
    expect(double.calls.deploy).toEqual([
      {
        entry: 'src/service.ts',
        config: {
          value: {
            extensions: [{ id: 'ext-a', nodes: {} }],
            state: { extension: 'ext-a', create: expect.any(Function) },
          },
          file: path.join(CWD, 'prisma.config.ts'),
        },
        name: 'shop',
        environment: 'feat-auth',
        cwd: CWD,
        onEvent: expect.any(Function),
        signal: expect.any(AbortSignal),
      },
    ]);
  });
});

/** `--json` runs the command, and the terminal frame on stdout is the machine surface. */
describe('--json', () => {
  for (const argv of [['deploy', '--entry', 'src/service.ts']]) {
    test(`\`${argv[0]} --json\` runs and emits one result frame`, async () => {
      const { cli, double } = composerCli();
      const result = await cli.run([...argv, '--json'], AS_TTY);

      expect(result.exitCode).toBe(0);
      expect(double.calls.deploy).toHaveLength(1);
      expect(
        result.json.filter((frame) => 'kind' in frame && frame.kind === 'result'),
      ).toHaveLength(1);
      expect(result.envelope).toMatchObject({ ok: true, commandId: argv[0] });
    });

    test(`\`${argv[0]} --format json\` runs the same way`, async () => {
      const { cli } = composerCli();
      const result = await cli.run([...argv, '--format', 'json'], AS_TTY);

      expect(result.exitCode).toBe(0);
      expect(
        result.json.filter((frame) => 'kind' in frame && frame.kind === 'result'),
      ).toHaveLength(1);
    });
  }
});

describe('credentials', () => {
  test('a signed-out deploy is refused before the handler runs — nothing is created anywhere', async () => {
    const { cli, double } = composerCli({ signedIn: false });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(result.exitCode).toBe(2);
    expect(plain(result.stderr)).toContain('CLI.CREDENTIALS_REQUIRED');
    expect(double.calls.deploy).toEqual([]);
  });

  test('a `prisma login` session reaches the operation as the engine client and its workspace, with no token', async () => {
    const { cli, double } = composerCli({ signedIn: 'session' });
    await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    const credentials = double.calls.deps.deploy[0]?.credentials;
    expect(credentials?.workspaceId).toBe('ws_1');
    expect(credentials?.client).toBeDefined();
    expect(Object.keys(credentials ?? {}).sort()).toEqual(['client', 'workspaceId']);
  });

  test('an environment token reaches the operation the same way, and no child is spawned', async () => {
    const { cli, double } = composerCli();
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(result.exitCode).toBe(0);
    expect(result.spawns).toEqual([]);
    const credentials = double.calls.deps.deploy[0]?.credentials;
    expect(credentials?.workspaceId).toBe('ws_1');
    expect(Object.keys(credentials ?? {}).sort()).toEqual(['client', 'workspaceId']);
    expect(double.calls.deploy[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("with both a session and an environment token, the workspace is the active credential's", async () => {
    const { cli, double } = composerCli({ signedIn: 'both' });
    await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(double.calls.deps.deploy[0]?.credentials?.workspaceId).toBeOneOf([
      'ws_session',
      'ws_env',
    ]);
  });

  test("a provider's console output during the operation goes to stderr, redacted like the deploy's own, and console is restored after", async () => {
    const multiLine = '-----BEGIN KEY-----\nabc"def\\ghi\n-----END KEY-----';
    const log = console.log;
    const stdoutWrite = spyOn(process.stdout, 'write');
    const consoleError = spyOn(console, 'error').mockImplementation(() => {});
    const operations = createOperationsDouble({});
    const deploy = operations.operations.deploy;
    try {
      const family = createComposerFamily({
        operations: {
          ...operations.operations,
          deploy: async (input, deps) => {
            deps.redaction?.addCredentialLookingValues(['provider-secret-91', multiLine]);
            console.log('provider chatter');
            console.table([{ a: 1 }]);
            console.warn('token %s', 'provider-secret-91');
            console.error({ key: multiLine });
            return deploy(input, deps);
          },
        },
      });
      const probe = createTestCli({
        ...mountAsHost(family),
        config: { deploy: validComposerSection() },
        environmentCredential: activeCredential(),
      });
      await probe.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

      expect(stdoutWrite).not.toHaveBeenCalled();
      const printed = consoleError.mock.calls.map((call) => call[0]);
      expect(printed).toContain('provider chatter');
      expect(printed).toContain('token [redacted]');
      expect(printed).toContain("{ key: '[redacted]' }");
      expect(JSON.stringify(printed)).not.toContain('provider-secret-91');
      expect(JSON.stringify(printed)).not.toContain('BEGIN KEY');
    } finally {
      stdoutWrite.mockRestore();
      consoleError.mockRestore();
    }
    expect(console.log).toBe(log);
  });
});

describe('a stored session', () => {
  const coreIndex = path.resolve(
    import.meta.dir,
    '../../../../../1-core/core/src/exports/index.ts',
  );
  const unused = () => {
    throw new Error('the converge is faked, so no descriptor body runs');
  };

  function appDir(): { readonly dir: string; readonly entry: string } {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-session-')));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'session-app' }));
    fs.writeFileSync(path.join(dir, 'prisma.config.ts'), 'export default {};\n');
    const entry = path.join(dir, 'service.ts');
    fs.writeFileSync(
      entry,
      [
        `import { module, service } from ${JSON.stringify(coreIndex)};`,
        "export default module('session-app', {}, ({ provision }) => {",
        "  provision(service({ name: 'app', extension: 'fixture-extension', type: 'fixture/compute', inputs: {}, params: {},",
        "    build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' } }), { id: 'app' });",
        '  return {};',
        '});',
      ].join('\n'),
    );
    return { dir, entry };
  }

  test('deploys with no PRISMA_SERVICE_TOKEN: the engine client reaches the providers and state, and no credential enters process.env', async () => {
    const app = appDir();
    const seen: { credentials: CallerCredentials[]; envDuringApply: unknown[] } = {
      credentials: [],
      envDuringApply: [],
    };
    const container: ContainerDescriptor = {
      ensure: async (input, credentials) => {
        if (credentials !== undefined) seen.credentials.push(credentials);
        return { input, serialize: () => JSON.stringify(input) };
      },
      locate: async () => undefined,
      remove: async () => {},
      deserialize: (serialized) => {
        const input: LocateContainerInput = JSON.parse(serialized);
        return { input, serialize: () => serialized };
      },
    };
    const section: PrismaAppConfig = {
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
          container,
          providers: ({ credentials }) => {
            if (credentials !== undefined) seen.credentials.push(credentials);
            return Layer.empty;
          },
        },
        { id: 'fixture-build', nodes: { node: { kind: 'build', assemble: unused } } },
      ],
      state: {
        extension: 'fixture-extension',
        create: (_container, credentials) => {
          if (credentials !== undefined) seen.credentials.push(credentials);
          return Layer.empty as never;
        },
      },
    };
    const double = createOperationsDouble({});
    const family = createComposerFamily({
      operations: {
        ...double.operations,
        deploy: (input, deps) =>
          deployWithDeps(input, {
            ...deps,
            runAssembler: async () => ({ dir: app.dir, entry: 'server.js' }),
            appConvergeEntry: reportingConvergeEntry({
              lower,
              localTargetProviders,
              devState,
              converge: async () => {
                seen.envDuringApply.push(
                  Object.keys(process.env).filter((name) =>
                    ['PRISMA_SERVICE_TOKEN', 'PRISMA_WORKSPACE_ID'].includes(name),
                  ),
                );
                return { kind: 'applied' };
              },
            }),
          }),
      },
    });
    const cli = createTestCli({
      commandFamilies: [family],
      ...mountAsHost(family),
      config: { deploy: section },
      credential: activeCredential(),
    });
    const saved = {
      token: process.env['PRISMA_SERVICE_TOKEN'],
      ws: process.env['PRISMA_WORKSPACE_ID'],
    };
    delete process.env['PRISMA_SERVICE_TOKEN'];
    delete process.env['PRISMA_WORKSPACE_ID'];
    try {
      const result = await cli.run(['deploy', '--entry', app.entry], { ...AS_TTY, cwd: app.dir });

      expect(plain(result.stderr)).not.toContain('✘');
      expect(result.exitCode).toBe(0);
      expect(seen.envDuringApply).toEqual([[]]);
      // The container, the providers and the state store each got the same engine client and workspace.
      expect(seen.credentials).toHaveLength(3);
      const [first] = seen.credentials;
      expect(first?.workspaceId).toBe('ws_1');
      expect(first?.client).toBeDefined();
      for (const credentials of seen.credentials) expect(credentials.client).toBe(first?.client);
    } finally {
      if (saved.token !== undefined) process.env['PRISMA_SERVICE_TOKEN'] = saved.token;
      if (saved.ws !== undefined) process.env['PRISMA_WORKSPACE_ID'] = saved.ws;
      fs.rmSync(app.dir, { recursive: true, force: true });
    }
  });
});

describe('settlement', () => {
  test('a failed converge renders the normal envelope and exits 2', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: notOk(
          new CliStructuredError(
            'DEPLOY.ENGINE_FAILED',
            'Alchemy could not deploy the app.\nPrismaApiError: quota exceeded',
          ),
        ),
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(result.exitCode).toBe(2);
    expect(plain(result.stderr)).toContain('DEPLOY.ENGINE_FAILED');
    expect(plain(result.stderr)).toContain('PrismaApiError: quota exceeded');
    expect(plain(result.stderr)).not.toContain('to reproduce this');
  });

  /**
   * A structured failure gets the ordinary envelope — and composer's `fix` prose has to survive
   * the translation into the engine's `nextActions`, which is the one part of
   * an envelope that changes representation at the family boundary.
   */
  test('a failure before the converge renders the normal envelope, remedy included', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: notOk(
          new CliStructuredError(
            'DEPLOY.NO_BUILT_ENTRY',
            'There is no built entry at dist/service.js.',
            { fix: 'Run your build first, then deploy again.' },
          ),
        ),
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(result.exitCode).toBe(2);
    expect(plain(result.stderr)).toContain('DEPLOY.NO_BUILT_ENTRY');
    expect(plain(result.stderr)).toContain('There is no built entry at dist/service.js.');
    expect(plain(result.stderr)).toContain('Run your build first, then deploy again.');
  });
});

describe('the run report', () => {
  const unwritable = new CliStructuredError(
    'DEPLOY.REPORT_UNWRITABLE',
    'Could not write the run report to /ci/run.json: EACCES',
    { meta: { path: '/ci/run.json' } },
  );

  test('a deploy that converged but could not write its report completes ok with its result, exit 4 and DEPLOY.REPORT_UNWRITABLE', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({
          summary: {
            app: 'shop',
            nodes: [{ address: 'shop.api', entities: [{ kind: 'compute-service', id: 'svc_1' }] }],
            findings: { unset: [] },
          },
          durationMs: 850,
          reportFailure: unwritable,
        }),
      },
    });
    const result = await cli.run(
      ['deploy', '--entry', 'src/service.ts', '--report', '/ci/run.json', '--json'],
      AS_TTY,
    );

    expect(result.exitCode).toBe(4);
    expect(result.envelope).toMatchObject({
      ok: true,
      exitCode: 4,
      result: { app: { name: 'shop' }, nodes: [{ address: 'shop.api' }], durationMs: 850 },
      diagnostics: [
        {
          code: 'DEPLOY.REPORT_UNWRITABLE',
          severity: 'error',
          meta: { path: '/ci/run.json' },
        },
      ],
    });
  });

  test('a person sees the deploy succeed, then the error that its report could not be written, and exit 4', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({
          summary: { app: 'shop', nodes: [], findings: { unset: [] } },
          durationMs: 850,
          reportFailure: unwritable,
        }),
      },
    });
    const result = await cli.run(
      ['deploy', '--entry', 'src/service.ts', '--report', '/ci/run.json'],
      AS_TTY,
    );

    expect(result.exitCode).toBe(4);
    const lines = plain(result.stderr).split('\n');
    const deployed = lines.findIndex((line) => line === '✔ Deployed shop to production in 850ms.');
    const failed = lines.findIndex(
      (line) =>
        line ===
        '✘ [DEPLOY.REPORT_UNWRITABLE] Could not write the run report to /ci/run.json: EACCES',
    );
    expect(deployed).toBeGreaterThan(-1);
    expect(failed).toBeGreaterThan(deployed);
  });

  test('a failed deploy whose report could not be written either reports that beside its error in diagnostics', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: notOk(
          new DeployFailure(
            new CliStructuredError('DEPLOY.ENGINE_FAILED', 'Alchemy could not deploy the app.'),
            unwritable,
          ),
        ),
      },
    });
    const result = await cli.run(
      ['deploy', '--entry', 'src/service.ts', '--report', '/ci/run.json', '--json'],
      AS_TTY,
    );

    expect(result.exitCode).toBe(2);
    expect(result.envelope).toMatchObject({
      ok: false,
      error: { code: 'DEPLOY.ENGINE_FAILED' },
      diagnostics: [{ code: 'DEPLOY.REPORT_UNWRITABLE', meta: { path: '/ci/run.json' } }],
    });
  });
});

describe('Ctrl-C', () => {
  /** A deploy that runs until the run is aborted, then reports DEPLOY.INTERRUPTED as the real operation does. */
  function interruptedCli(controller: AbortController) {
    const double = createOperationsDouble({});
    const family = createComposerFamily({
      operations: {
        ...double.operations,
        deploy: async (input) => {
          controller.abort();
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted === true) resolve();
            input.signal?.addEventListener('abort', () => resolve());
          });
          return notOk(
            new CliStructuredError('DEPLOY.INTERRUPTED', 'The deploy was interrupted.', {
              fix: 'Deploy again to finish.',
            }),
          );
        },
      },
    });
    return createTestCli({
      ...mountAsHost(family),
      config: { deploy: validComposerSection() },
      environmentCredential: activeCredential(),
    });
  }

  test('an interrupted deploy exits 130, and the human output says it was interrupted and how to finish', async () => {
    const controller = new AbortController();
    const result = await interruptedCli(controller).run(['deploy', '--entry', 'src/service.ts'], {
      ...AS_TTY,
      abort: controller.signal,
    });

    expect(result.exitCode).toBe(130);
    const lines = plain(result.stderr).split('\n');
    expect(lines).toContain('✘ [CLI.ABORTED] The command was aborted before it completed.');
    expect(lines).toContain('✘ [DEPLOY.INTERRUPTED] The deploy was interrupted.');
    expect(lines).toContain('→ Deploy again to finish.');
  });

  test('in JSON, the run ends CLI.ABORTED with DEPLOY.INTERRUPTED in its diagnostics', async () => {
    const controller = new AbortController();
    const result = await interruptedCli(controller).run(
      ['deploy', '--entry', 'src/service.ts', '--json'],
      { ...AS_TTY, abort: controller.signal },
    );

    expect(result.exitCode).toBe(130);
    expect(result.envelope).toMatchObject({
      ok: false,
      error: { code: 'CLI.ABORTED' },
      diagnostics: [
        {
          code: 'DEPLOY.INTERRUPTED',
          summary: 'The deploy was interrupted.',
          nextActions: [{ kind: 'user-choice', label: 'Deploy again to finish.' }],
        },
      ],
    });
  });
});

describe('what a successful run presents', () => {
  test('deploy reports the app and a row per deployed node', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({
          summary: {
            app: 'shop',
            nodes: [
              { address: 'catalog.service', entities: [{ kind: 'Worker', id: 'catalog-worker' }] },
              { address: 'orders.service', entities: [{ kind: 'Worker', id: 'orders-worker' }] },
            ],
            findings: { unset: [] },
          },
          durationMs: 575_000,
        }),
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(result.exitCode).toBe(0);
    expect(plain(result.stderr)).toContain('Deployed shop to production in 9m 35s.');
    expect(plain(result.stderr)).toContain('catalog.service');
    expect(plain(result.stderr)).toContain('Worker orders-worker');
    expect(result.presented?.data).toEqual({
      app: { name: 'shop' },
      environment: 'production',
      nodes: [
        { address: 'catalog.service', entities: [{ kind: 'Worker', id: 'catalog-worker' }] },
        { address: 'orders.service', entities: [{ kind: 'Worker', id: 'orders-worker' }] },
      ],
      durationMs: 575_000,
    });
  });

  test('piped, prints one line per deployed entity: address, kind, id and URL, and none for a node without entities', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({
          summary: {
            app: 'shop',
            nodes: [
              {
                address: 'catalog.service',
                entities: [
                  {
                    kind: 'compute-service',
                    id: 'svc_1',
                    url: 'https://catalog.example.com',
                  },
                ],
              },
              {
                address: 'catalog.database',
                entities: [{ kind: 'postgres-database', id: 'db_1' }],
              },
              { address: 'catalog.credentials', entities: [] },
            ],
            findings: { unset: [] },
          },
          durationMs: 575_000,
        }),
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], { cwd: CWD });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      'catalog.service\tcompute-service\tsvc_1\thttps://catalog.example.com\n' +
        'catalog.database\tpostgres-database\tdb_1\t\n',
    );
  });

  test('--json returns the app, the environment, each node and the duration, with no summary wrapper', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({
          summary: {
            app: 'shop',
            nodes: [{ address: 'shop.db', entities: [{ kind: 'postgres-database', id: 'db_1' }] }],
            findings: { unset: [] },
          },
          durationMs: 850,
        }),
      },
    });
    const result = await cli.run(
      ['deploy', '--entry', 'src/service.ts', '--environment', 'staging', '--json'],
      AS_TTY,
    );

    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      ok: true,
      result: {
        app: { name: 'shop' },
        environment: 'staging',
        nodes: [{ address: 'shop.db', entities: [{ kind: 'postgres-database', id: 'db_1' }] }],
        durationMs: 850,
      },
      diagnostics: [],
    });
  });

  test('each platform variable with no value is a warning, with the commands that set it, and not part of the result', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({
          summary: {
            app: 'shop',
            nodes: [],
            findings: {
              unset: [
                {
                  name: 'EMAIL_API_KEY',
                  readers: [{ kind: 'field', service: 'shop.email', path: 'apiKey' }],
                  commands: ['prisma env set EMAIL_API_KEY'],
                },
                { name: 'MAIL_FROM', readers: [], commands: [] },
                {
                  name: 'STRIPE_KEY',
                  readers: [{ kind: 'left-out-file', service: 'shop.web', file: '.env' }],
                  commands: ['prisma env set STRIPE_KEY'],
                },
              ],
            },
          },
          durationMs: 850,
        }),
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts', '--json'], AS_TTY);

    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      ok: true,
      diagnostics: [
        {
          code: 'DEPLOY.PLATFORM_VARIABLE_UNSET',
          severity: 'warn',
          summary: 'The platform variable EMAIL_API_KEY has no value.',
          why: 'It is read by service "shop.email", field "apiKey".',
          nextActions: [
            {
              kind: 'run-command',
              label: 'Set EMAIL_API_KEY',
              command: 'prisma env set EMAIL_API_KEY',
            },
          ],
          meta: { name: 'EMAIL_API_KEY' },
        },
        {
          code: 'DEPLOY.PLATFORM_VARIABLE_UNSET',
          severity: 'warn',
          summary: 'The platform variable MAIL_FROM has no value.',
          nextActions: [],
        },
        {
          code: 'DEPLOY.PLATFORM_VARIABLE_UNSET',
          severity: 'warn',
          summary: 'The platform variable STRIPE_KEY has no value.',
          why: 'It is set in ".env" of service "shop.web", which the deploy does not upload.',
          nextActions: [
            {
              kind: 'run-command',
              label: 'Set STRIPE_KEY',
              command: 'prisma env set STRIPE_KEY',
            },
          ],
          meta: {
            name: 'STRIPE_KEY',
            readers: [{ kind: 'left-out-file', service: 'shop.web', file: '.env' }],
          },
        },
      ],
    });
    expect(JSON.stringify(result.envelope?.ok && result.envelope.result)).not.toContain(
      'MAIL_FROM',
    );
  });
});

describe('step events', () => {
  const findings: PreflightFindings = {
    unset: [
      {
        name: 'EMAIL_API_KEY',
        readers: [{ kind: 'field', service: 'shop.email', path: 'apiKey' }],
        commands: [
          "prisma project variable add 'EMAIL_API_KEY=<value>' --project 'proj_1' --group preview",
        ],
      },
    ],
  };
  const deployEvents: NonNullable<Fixtures>['deployEvents'] = [
    { kind: 'step-started', step: { name: 'assemble' } },
    { kind: 'step-started', step: { name: 'assemble-service', address: 'console' } },
    {
      kind: 'step-finished',
      step: { name: 'assemble-service', address: 'console' },
      outcome: 'ok',
      durationMs: 221_780,
      data: { strategy: 'traced', filesTraced: 975 },
    },
    { kind: 'step-finished', step: { name: 'assemble' }, outcome: 'ok', durationMs: 222_380 },
    { kind: 'step-started', step: { name: 'preflight' } },
    {
      kind: 'step-finished',
      step: { name: 'preflight' },
      outcome: 'ok',
      durationMs: 38_170,
      data: { checked: 53, unset: 1 },
    },
    { kind: 'preflight-findings', findings },
    { kind: 'step-started', step: { name: 'record' } },
    { kind: 'step-finished', step: { name: 'record' }, outcome: 'failed', durationMs: 850 },
  ];
  const deploy = ok({
    summary: {
      app: 'shop',
      nodes: [
        {
          address: 'console',
          entities: [
            { kind: 'compute-service', id: 'cps_1', url: 'https://console.ewr.prisma.build' },
          ],
        },
        { address: 'db', entities: [{ kind: 'postgres', id: 'db_1' }] },
      ],
      findings,
    },
    durationMs: 12_300,
  });

  test('a person sees each step start and finish with its duration, then the URLs, the total and a warning per platform variable with no value', async () => {
    const { cli } = composerCli({ fixtures: { deploy, deployEvents } });
    const result = await cli.run(
      ['deploy', '--entry', 'src/service.ts', '--environment', 'pr-7'],
      AS_TTY,
    );

    expect(result.exitCode).toBe(0);
    const lines = plain(result.stderr).split('\n');
    const unsetBlock = [
      'Platform variables with no value:',
      '  - EMAIL_API_KEY  (read by service "shop.email", field "apiKey")',
      "    prisma project variable add 'EMAIL_API_KEY=<value>' --project 'proj_1' --group preview",
    ];
    const expected = [
      '▸ assemble services',
      '▸ assemble console',
      '✔ assemble console (3m 42s)',
      '✔ assemble services (3m 42s)',
      '▸ check environment variables',
      '✔ check environment variables (38.2s)',
      ...unsetBlock,
      '▸ record result',
      '✘ record result (850ms)',
      'console: https://console.ewr.prisma.build',
      '⚠ [DEPLOY.PLATFORM_VARIABLE_UNSET] The platform variable EMAIL_API_KEY has no value.',
      '  why: It is read by service "shop.email", field "apiKey".',
      "→ Set EMAIL_API_KEY: prisma project variable add 'EMAIL_API_KEY=<value>' --project 'proj_1' --group preview",
    ];
    expect(lines.filter((line) => expected.includes(line))).toEqual(expected);
    expect(
      lines.findIndex((line) => line.includes('Deployed shop to pr-7 in 12.3s.')),
    ).toBeLessThan(lines.findIndex((line) => line.includes('DEPLOY.PLATFORM_VARIABLE_UNSET')));
  });

  test('advice is printed under the variable, and is a next action at the end and with --json', async () => {
    const unset: PreflightFindings = {
      unset: [
        {
          name: 'DATABASE_URL',
          readers: [{ kind: 'left-out-file', service: 'shop.web', file: '.env' }],
          commands: [],
          advice: 'Set the URL of this environment.',
        },
      ],
    };
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({ summary: { app: 'shop', nodes: [], findings: unset }, durationMs: 850 }),
        deployEvents: [{ kind: 'preflight-findings', findings: unset }],
      },
    });

    const person = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);
    const json = await cli.run(['deploy', '--entry', 'src/service.ts', '--json'], AS_TTY);

    const text = plain(person.stderr);
    expect(text).toContain(
      'Platform variables with no value:\n' +
        '  - DATABASE_URL  (set in ".env" of service "shop.web", which the deploy does not upload)\n' +
        '    Set the URL of this environment.\n',
    );
    expect(text).toContain(
      '⚠ [DEPLOY.PLATFORM_VARIABLE_UNSET] The platform variable DATABASE_URL has no value.\n' +
        '  why: It is set in ".env" of service "shop.web", which the deploy does not upload.\n' +
        '→ Set the URL of this environment.\n',
    );
    expect(json.envelope?.diagnostics).toEqual([
      expect.objectContaining({
        code: 'DEPLOY.PLATFORM_VARIABLE_UNSET',
        why: 'It is set in ".env" of service "shop.web", which the deploy does not upload.',
        nextActions: [{ kind: 'user-choice', label: 'Set the URL of this environment.' }],
      }),
    ]);
  });

  test("each resource Alchemy applies is a step under apply, and Alchemy's log lines are messages", async () => {
    const step = {
      name: 'apply-resource',
      resourceId: 'shop.api',
      resourceType: 'Prisma.Deployment',
    } as const;
    const { cli } = composerCli({
      fixtures: {
        deploy,
        deployEvents: [
          { kind: 'step-started', step: { name: 'apply' } },
          { kind: 'step-started', step: { ...step, status: 'creating' } },
          { kind: 'message', severity: 'info', text: 'shop.api: uploading 3 files' },
          {
            kind: 'step-finished',
            step: { ...step, status: 'created' },
            outcome: 'ok',
            durationMs: 1_200,
          },
        ],
      },
    });
    const human = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);
    const json = await composerCli({
      fixtures: {
        deploy,
        deployEvents: [{ kind: 'step-started', step: { ...step, status: 'creating' } }],
      },
    }).cli.run(['deploy', '--entry', 'src/service.ts', '--json'], AS_TTY);

    const lines = plain(human.stderr).split('\n');
    expect(lines).toContain('▸ creating shop.api');
    expect(lines).toContain('shop.api: uploading 3 files');
    expect(lines).toContain('✔ created shop.api (1.2s)');
    expect(json.json[1]).toMatchObject({
      kind: 'step-started',
      step: 'creating shop.api',
      id: 'deploy.apply.shop.api',
      parentId: 'deploy.apply',
      data: { resourceType: 'Prisma.Deployment' },
    });
  });

  test('the closing warnings about platform variables come from the summary, not from the preflight event', async () => {
    const fromSummary: PreflightFindings = {
      unset: [
        {
          name: 'MAIL_FROM',
          readers: [{ kind: 'unread', node: 'shop.mail' }],
          commands: ["prisma project variable add 'MAIL_FROM=<value>' --project 'proj_1'"],
        },
      ],
    };
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({ summary: { app: 'shop', nodes: [], findings: fromSummary }, durationMs: 0 }),
        deployEvents: [{ kind: 'preflight-findings', findings }],
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    const lines = plain(result.stderr).split('\n');
    const deployed = lines.findIndex((line) => line.includes('Deployed shop'));
    const before = lines.slice(0, deployed).join('\n');
    const after = lines.slice(deployed).join('\n');
    expect(deployed).toBeGreaterThan(-1);
    expect(before).toContain('EMAIL_API_KEY');
    expect(before).not.toContain('MAIL_FROM');
    expect(after).toContain(
      '⚠ [DEPLOY.PLATFORM_VARIABLE_UNSET] The platform variable MAIL_FROM has no value.',
    );
    expect(after).toContain('  why: It is named by resource "shop.mail", read by no service.');
    expect(after).not.toContain('EMAIL_API_KEY');
  });

  test('nothing prints for findings that list no variable', async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy: ok({ summary: { app: 'shop', nodes: [], findings: { unset: [] } }, durationMs: 0 }),
        deployEvents: [{ kind: 'preflight-findings', findings: { unset: [] } }],
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts'], AS_TTY);

    expect(result.exitCode).toBe(0);
    expect(plain(result.stderr)).not.toContain('Platform variables');
    expect(plain(result.stderr)).not.toContain('DEPLOY.PLATFORM_VARIABLE_UNSET');
  });

  test("a finished step's durationMs is the measured one, even when the adapter reported its own", async () => {
    const { cli } = composerCli({
      fixtures: {
        deploy,
        deployEvents: [
          { kind: 'step-started', step: { name: 'assemble-service', address: 'console' } },
          {
            kind: 'step-finished',
            step: { name: 'assemble-service', address: 'console' },
            outcome: 'ok',
            durationMs: 500,
            data: { durationMs: 1, filesTraced: 3 },
          },
        ],
      },
    });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts', '--json'], AS_TTY);

    expect(result.json[2]).toMatchObject({ data: { durationMs: 500, filesTraced: 3 } });
  });

  test('json mode streams each step with its id, parent and data, then the endpoints and the result', async () => {
    const { cli } = composerCli({ fixtures: { deploy, deployEvents } });
    const result = await cli.run(['deploy', '--entry', 'src/service.ts', '--json'], AS_TTY);

    expect(result.exitCode).toBe(0);
    expect(result.json.map((frame) => ('kind' in frame ? frame.kind : undefined))).toEqual([
      'start',
      'step-started',
      'step-started',
      'step-finished',
      'step-finished',
      'step-started',
      'step-finished',
      'message',
      'step-started',
      'step-finished',
      'endpoint',
      'result',
    ]);
    expect(result.json[2]).toMatchObject({
      kind: 'step-started',
      step: 'assemble console',
      id: 'deploy.assemble.console',
      parentId: 'deploy.assemble',
    });
    expect(result.json[3]).toMatchObject({
      kind: 'step-finished',
      id: 'deploy.assemble.console',
      outcome: 'ok',
      data: { durationMs: 221_780, strategy: 'traced', filesTraced: 975 },
    });
    expect(result.json[6]).toMatchObject({
      id: 'deploy.preflight',
      data: { durationMs: 38_170, checked: 53, unset: 1 },
    });
    expect(result.json[7]).toMatchObject({
      kind: 'message',
      data: { unset: [{ name: 'EMAIL_API_KEY', readers: [{ service: 'shop.email' }] }] },
    });
    expect(result.json[10]).toMatchObject({
      kind: 'endpoint',
      name: 'console',
      url: 'https://console.ewr.prisma.build',
    });
    expect(result.json[11]).toMatchObject({
      kind: 'result',
      envelope: { ok: true, result: { app: { name: 'shop' }, durationMs: 12_300 } },
    });
  });
});
