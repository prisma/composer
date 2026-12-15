/** Each command's real `--json` result, and the run reports real deploys wrote, fit the types the published JSON Schemas are written from. */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createOperationsDouble } from '@internal/cli/testing';
import type { ContainerDescriptor } from '@internal/core/config';
import { type LowerOptions, lower } from '@internal/core/deploy';
import { devState, localTargetProviders } from '@internal/core/local-target';
import { ok } from '@internal/foundation/result';
import type { EngineEvent } from '@prisma/cli-engine';
import { createTestCli, mintTestJwt } from '@prisma/cli-engine/testing';
import { type } from 'arktype';
import * as Layer from 'effect/Layer';
import { createComposerFamily, realOperations } from '../src/exports/family.ts';
import {
  deployListResultType,
  deployResultType,
  devResultType,
  devStopResultType,
  devUrlResultType,
  emulatorListResultType,
  runReportType,
  schemaDocuments,
} from '../src/schemas.ts';

const CONFIG = {
  extensions: [{ id: 'ext-a', nodes: {} }],
  state: { extension: 'ext-a', create: () => undefined },
};

const GROUPS = {
  deploy: { brief: 'Deploy the app.' },
  dev: { brief: 'Run the app on this machine.' },
  emulator: { brief: 'The local emulators on this machine.' },
};

const CREDENTIAL = {
  token: mintTestJwt({
    sub: 'user_1',
    workspace_id: 'ws_1',
    exp: Math.floor(Date.now() / 1000) + 3600,
  }),
  refreshToken: undefined,
  expiresAt: new Date(Date.now() + 3_600_000),
};

function cliWith(options: Parameters<typeof createComposerFamily>[0], config: object = CONFIG) {
  const family = createComposerFamily(options);
  return createTestCli({
    commandFamilies: [family],
    commands: family.commands,
    groups: GROUPS,
    config: { deploy: config },
    credential: CREDENTIAL,
  });
}

/** The envelope's result, after checking the run succeeded. */
function resultOf(run: { readonly envelope: unknown }): unknown {
  const envelope = run.envelope;
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    !('ok' in envelope) ||
    envelope.ok !== true ||
    !('result' in envelope)
  ) {
    throw new Error(`expected a completed envelope, got ${JSON.stringify(envelope)}`);
  }
  return envelope.result;
}

function expectFits(schema: { assert: (data: unknown) => unknown }, data: unknown) {
  expect(() => schema.assert(data)).not.toThrow();
}

describe('the published schemas', () => {
  test('each published file is the JSON Schema reviewed in the snapshot', () => {
    for (const [file, schema] of schemaDocuments()) expect(schema).toMatchSnapshot(file);
  });

  test('deploy', async () => {
    const double = createOperationsDouble({
      deploy: ok({
        summary: {
          app: 'shop',
          nodes: [
            {
              address: 'shop.api',
              entities: [
                {
                  kind: 'compute-service',
                  id: 'svc_1',
                  url: 'https://api.prisma.app',
                  details: { input: '{}' },
                },
              ],
            },
            { address: 'shop.keys', entities: [] },
          ],
          findings: {
            unset: [
              { name: 'MAIL_FROM', readers: [{ kind: 'unread', node: 'shop.mail' }], commands: [] },
            ],
          },
        },
        durationMs: 12,
      }),
    });
    const run = await cliWith({ operations: double.operations }).run([
      'deploy',
      '--entry',
      'src/service.ts',
      '--json',
    ]);

    expectFits(deployResultType, resultOf(run));
  });

  test('dev, stopped', async () => {
    const double = createOperationsDouble({
      devEndpoints: [{ address: 'shop.web', url: 'http://localhost:3000' }],
    });
    const interrupt = new AbortController();
    const run = await cliWith({ operations: double.operations }).run(
      ['dev', '--entry', 'src/service.ts', '--json'],
      {
        abort: interrupt.signal,
        onEvent: (event: EngineEvent) => {
          if (event.kind === 'status' && event.status === 'ready') interrupt.abort();
        },
      },
    );

    expect(resultOf(run)).toEqual({});
    expectFits(devResultType, resultOf(run));
  });

  test('dev url', async () => {
    const double = createOperationsDouble({
      devUrl: ok({
        address: 'shop.web',
        kind: 'service',
        url: 'http://localhost:3000',
        state: 'running',
        runs: 'dev-server',
      }),
    });
    const run = await cliWith({ operations: double.operations }).run([
      'dev',
      'url',
      'shop.web',
      '--json',
    ]);

    expectFits(devUrlResultType, resultOf(run));
  });

  test('dev stop', async () => {
    const double = createOperationsDouble({
      devStop: ok({
        app: 'shop',
        environment: 'dev',
        stopped: [{ address: 'shop.web', kind: 'service' }],
      }),
    });
    const run = await cliWith({ operations: double.operations }).run(['dev', 'stop', '--json']);

    expectFits(devStopResultType, resultOf(run));
  });

  test('deploy list', async () => {
    const run = await cliWith({
      listDeployed: async () =>
        ok([
          { address: 'shop', kind: 'module', entities: [{ kind: 'project', id: 'proj_1' }] },
          {
            address: 'shop.api',
            kind: 'service',
            entities: [{ kind: 'compute-service', id: 'svc_1', url: 'https://api.prisma.app' }],
          },
          { address: 'shop.catalog', kind: 'module', entities: [] },
        ]),
    }).run(['deploy', 'list', '--json']);

    expectFits(deployListResultType, resultOf(run));
  });

  test('emulator list', async () => {
    const run = await cliWith({
      listEmulators: async () =>
        ok({
          emulators: [
            {
              kind: 'service',
              running: true,
              url: 'http://127.0.0.1:4300',
              instances: [
                {
                  id: 'svc_1',
                  kind: 'service',
                  url: 'http://localhost:3000',
                  state: 'running',
                  labels: { 'composer.address': 'shop.web' },
                },
              ],
              error: null,
            },
            { kind: 'database', running: false, url: null, instances: [], error: null },
            {
              kind: 'bucket',
              running: true,
              url: 'http://127.0.0.1:4301',
              instances: [],
              error: { code: 'DEV.EMULATOR_UNREACHABLE', message: 'connection refused' },
            },
          ],
        }),
    }).run(['emulator', 'list', '--json']);

    expectFits(emulatorListResultType, resultOf(run));
  });

  test('the report a failed deploy writes', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-report-schema-')));
    try {
      fs.writeFileSync(path.join(dir, 'prisma.config.ts'), '');
      const report = path.join(dir, 'report.json');
      const run = await cliWith({ operations: realOperations }).run(
        ['deploy', '--entry', 'missing.ts', '--report', report, '--json'],
        { cwd: dir },
      );

      expect(run.exitCode).toBe(2);
      const written: unknown = JSON.parse(fs.readFileSync(report, 'utf8'));
      expect(written).toMatchObject({ version: 3, outcome: 'failed' });
      expectFits(runReportType, written);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the report a successful deploy writes', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-report-schema-')));
    try {
      fs.writeFileSync(path.join(dir, 'prisma.config.ts'), '');
      fs.writeFileSync(
        path.join(dir, 'app.ts'),
        [
          `import { appRoot, service } from ${JSON.stringify(import.meta.resolve('@prisma/composer'))};`,
          "export default appRoot('shop', ({ provision }) => {",
          '  provision(',
          "    service({ name: 'api', extension: 'ext-a', type: 'fixture/compute', inputs: {}, params: {},",
          "      build: { extension: 'fixture-build', type: 'node', module: import.meta.url, entry: 'dist/server.js' } }),",
          "    { id: 'api' },",
          '  );',
          '});',
        ].join('\n'),
      );
      const report = path.join(dir, 'report.json');
      let deploymentReport: LowerOptions['report'];
      const appConvergeEntry = {
        lower: (...args: Parameters<typeof lower>) => {
          deploymentReport = args[2].report;
          return lower(...args);
        },
        // Stands in for Alchemy's apply, which runs the deployment report.
        converge: async () => {
          deploymentReport?.({ app: 'shop', nodes: [], findings: { unset: [] } });
          return { kind: 'applied' } as const;
        },
        localTargetProviders,
        devState,
      };
      const unused = () => {
        throw new Error('the stand-in converge runs no descriptor');
      };
      const container: ContainerDescriptor = {
        ensure: async (input) => ({ input, serialize: () => JSON.stringify(input) }),
        locate: async () => undefined,
        remove: async () => {},
        deserialize: (serialized) => ({
          input: JSON.parse(serialized),
          serialize: () => serialized,
        }),
      };
      const run = await cliWith(
        {
          operations: {
            ...realOperations,
            deploy: (input, deps) =>
              realOperations.deploy(input, {
                ...deps,
                appConvergeEntry,
                runAssembler: async () => ({ dir, entry: 'server.js' }),
              }),
          },
        },
        {
          extensions: [
            {
              id: 'ext-a',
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
            },
            { id: 'fixture-build', nodes: { node: { kind: 'build', assemble: unused } } },
          ],
          state: { extension: 'ext-a', create: () => Layer.empty },
        },
      ).run(['deploy', '--entry', 'app.ts', '--report', report, '--json'], { cwd: dir });

      expect(run.exitCode).toBe(0);
      const written: unknown = JSON.parse(fs.readFileSync(report, 'utf8'));
      expect(written).toMatchObject({ version: 3, outcome: 'succeeded', app: { name: 'shop' } });
      expectFits(runReportType, written);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('every object accepts a key it does not declare, and an open set accepts a new value', () => {
    expectFits(devUrlResultType, {
      address: 'shop.web',
      kind: 'queue',
      url: 'http://localhost:3000',
      status: 'starting',
      added: true,
    });
    expect(devUrlResultType({ address: 'shop.web', kind: 'service', url: 'x' })).toBeInstanceOf(
      type.errors,
    );
  });
});
