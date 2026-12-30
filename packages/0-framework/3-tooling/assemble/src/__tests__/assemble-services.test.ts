import { describe, expect, test } from 'bun:test';
import type { ServiceNode } from '@internal/core';
import { Load, module, service } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import type { ServeInput } from '@internal/core/deploy';
import { CliStructuredError } from '@internal/foundation/errors';
import { AssembleError } from '../assemble-error.ts';
import { type AssembleEvent, assembleServices } from '../assemble-services.ts';

const CWD = '/deploy-cwd';
const OPTIONS = { configDirectory: '/app' };

const fakeRun = async (node: ServiceNode) => ({
  dir: `/bundles/${node.name}`,
  entry: 'server.js',
});

const emptyConfig: PrismaAppConfig = {
  extensions: [],
  state: {
    extension: 'test/pack',
    create: () => {
      throw new Error('state.create() must not be called by assembleServices()');
    },
  },
};

const makeService = (name: string, build: Partial<ServiceNode['build']> = {}) =>
  service({
    name,
    extension: 'test/pack',
    type: 'fixture/service',
    inputs: {},
    params: {},
    build: {
      extension: '@fixture/node-adapter',
      type: 'node',
      module: 'file:///fixtures/service.ts',
      entry: 'server.js',
      ...build,
    },
  });

describe('assembleServices()', () => {
  test('a module root produces `bundles` keyed by each service’s full hierarchical address', async () => {
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(makeService('auth'), { id: 'auth' });
      provision(makeService('storefront'), { id: 'storefront' });
      return {};
    });
    const graph = Load(root);

    const assembled = await assembleServices(graph, emptyConfig, CWD, fakeRun, undefined, OPTIONS);

    expect(assembled.bundles).toEqual({
      'fixture-module.auth': { dir: '/bundles/auth', entry: 'server.js' },
      'fixture-module.storefront': { dir: '/bundles/storefront', entry: 'server.js' },
    });
  });

  test('a service provisioned by a NESTED module keys its bundle by the dotted address (H1)', async () => {
    const inner = module('auth', {}, ({ provision }) => {
      provision(makeService('auth-api'), { id: 'api' });
      return {};
    });
    const root = module('shop', {}, ({ provision }) => {
      provision(inner, { id: 'auth' });
      return {};
    });
    const graph = Load(root);

    const assembled = await assembleServices(graph, emptyConfig, CWD, fakeRun, undefined, OPTIONS);

    expect(Object.keys(assembled.bundles)).toEqual(['shop.auth.api']);
  });

  test('a module with no provisioned services throws AssembleError', async () => {
    const root = module('empty-module', {}, () => ({}));
    const graph = Load(root);

    await expect(
      assembleServices(graph, emptyConfig, CWD, fakeRun, undefined, OPTIONS),
    ).rejects.toThrow(AssembleError);
  });

  test('the RunAssembler seam receives each service’s graph address and the deploy cwd', async () => {
    const seen: Array<{ address: string; cwd: string }> = [];
    const run = async (node: ServiceNode, address: string, cwd: string) => {
      seen.push({ address, cwd });
      return { dir: `/bundles/${node.name}`, entry: 'server.js' };
    };
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(makeService('auth'), { id: 'auth' });
      return {};
    });
    const graph = Load(root);

    await assembleServices(graph, emptyConfig, CWD, run, undefined, OPTIONS);

    expect(seen).toEqual([{ address: 'fixture-module.auth', cwd: CWD }]);
  });

  test("the default RunAssembler routes through the config's build descriptor — (build.extension, build.type), any community id — and forwards the address, cwd and config directory", async () => {
    // A made-up extension + type a community build adapter could use —
    // nothing in this package recognizes either specially; the registry the
    // config carries is the whole routing table.
    const seen: Array<{ type: string; address: string; cwd: string; configDirectory: string }> = [];
    const config: PrismaAppConfig = {
      extensions: [
        {
          id: '@community/cron-adapter',
          nodes: {
            cron: {
              kind: 'build',
              assemble: async (input) => {
                seen.push({
                  type: input.build.type,
                  address: input.address,
                  cwd: input.cwd,
                  configDirectory: input.configDirectory,
                });
                return { dir: '/bundles/cron', entry: input.build.entry ?? '' };
              },
            },
          },
        },
      ],
      state: emptyConfig.state,
    };
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(
        makeService('svc', { extension: '@community/cron-adapter', type: 'cron', entry: 'x' }),
        { id: 'svc' },
      );
      return {};
    });
    const graph = Load(root);

    const assembled = await assembleServices(graph, config, CWD, undefined, undefined, OPTIONS);

    expect(seen).toEqual([
      { type: 'cron', address: 'fixture-module.svc', cwd: CWD, configDirectory: '/app' },
    ]);
    expect(assembled.bundles['fixture-module.svc']).toEqual({ dir: '/bundles/cron', entry: 'x' });
  });

  test('each service reports its start and end, carrying what its build descriptor reported and warned about', async () => {
    const config: PrismaAppConfig = {
      extensions: [
        {
          id: '@community/adapter',
          nodes: {
            loud: {
              kind: 'build',
              assemble: async (input) => {
                input.report?.({ strategy: 'copy', files: 3 });
                input.warn?.('the bundle is large');
                return { dir: '/bundles/loud', entry: 'x' };
              },
            },
            quiet: { kind: 'build', assemble: async () => ({ dir: '/bundles/quiet', entry: 'x' }) },
          },
        },
      ],
      state: emptyConfig.state,
    };
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(makeService('loud', { extension: '@community/adapter', type: 'loud' }), {
        id: 'loud',
      });
      provision(makeService('quiet', { extension: '@community/adapter', type: 'quiet' }), {
        id: 'quiet',
      });
      return {};
    });
    const events: AssembleEvent[] = [];

    await assembleServices(
      Load(root),
      config,
      CWD,
      undefined,
      (event) => events.push(event),
      OPTIONS,
    );

    expect(events).toEqual([
      { kind: 'service-started', address: 'fixture-module.loud' },
      {
        kind: 'service-warning',
        address: 'fixture-module.loud',
        text: 'the bundle is large',
      },
      {
        kind: 'service-assembled',
        address: 'fixture-module.loud',
        data: { strategy: 'copy', files: 3 },
      },
      { kind: 'service-started', address: 'fixture-module.quiet' },
      { kind: 'service-assembled', address: 'fixture-module.quiet', data: {} },
    ]);
  });

  test("a build whose extension isn't configured throws AssembleError naming it and the config fix", async () => {
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(makeService('svc'), { id: 'svc' });
      return {};
    });
    const graph = Load(root);

    const error: unknown = await assembleServices(
      graph,
      emptyConfig,
      CWD,
      undefined,
      undefined,
      OPTIONS,
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AssembleError);
    if (!(error instanceof AssembleError)) throw new Error('unreachable');
    expect(error.code).toBe('ASSEMBLE.EXTENSION_MISSING');
    expect(error.message).toMatch(/No extension "@fixture\/node-adapter" is configured/);
    expect(error.fix).toBe('Add it to `extensions` in the `deploy` section of prisma.config.ts.');
  });

  test('a build routed to a non-build descriptor throws AssembleError naming the kinds', async () => {
    const resourceDescriptor = Object.assign(
      () => {
        throw new Error('descriptor body must not run');
      },
      { kind: 'resource' as const },
    );
    const config: PrismaAppConfig = {
      extensions: [{ id: '@fixture/node-adapter', nodes: { node: resourceDescriptor } }],
      state: emptyConfig.state,
    };
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(makeService('svc'), { id: 'svc' });
      return {};
    });
    const graph = Load(root);

    const error: unknown = await assembleServices(
      graph,
      config,
      CWD,
      undefined,
      undefined,
      OPTIONS,
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AssembleError);
    if (!(error instanceof AssembleError)) throw new Error('unreachable');
    expect(error.code).toBe('ASSEMBLE.DESCRIPTOR_KIND_MISMATCH');
    expect(error.message).toMatch(/is a "resource" descriptor/);
    expect(error.why).toContain('needs a "build" descriptor');
  });

  test('a rejecting RunAssembler is structured as ASSEMBLE.BUILD_FAILED carrying the address and the cause', async () => {
    const cause = new Error('no built entry at /some/dist/server.js');
    const failingRun = async () => {
      throw cause;
    };
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(makeService('auth'), { id: 'auth' });
      return {};
    });
    const graph = Load(root);

    const error: unknown = await assembleServices(
      graph,
      emptyConfig,
      CWD,
      failingRun,
      undefined,
      OPTIONS,
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AssembleError);
    if (!(error instanceof AssembleError)) throw new Error('unreachable');
    expect(error.code).toBe('ASSEMBLE.BUILD_FAILED');
    expect(error.message).toBe('no built entry at /some/dist/server.js');
    expect(error.meta).toEqual({ address: 'fixture-module.auth' });
    expect(error.cause).toBe(cause);
  });

  test('a RunAssembler throwing an already-structured error passes it through unwrapped', async () => {
    const structured = new AssembleError('ASSEMBLE.BUILD_FAILED', 'already structured', {
      meta: { address: 'auth' },
    });
    const failingRun = async () => {
      throw structured;
    };
    const root = module('fixture-module', {}, ({ provision }) => {
      provision(makeService('auth'), { id: 'auth' });
      return {};
    });
    const graph = Load(root);

    const error: unknown = await assembleServices(
      graph,
      emptyConfig,
      CWD,
      failingRun,
      undefined,
      OPTIONS,
    ).catch((e: unknown) => e);

    expect(error).toBe(structured);
  });
});

describe('assembleServices({ devServers }) (ADR-0056)', () => {
  const server = { cwd: '/app/web', argv: () => ['next', 'dev'], display: 'next dev' };
  const devConfig = (
    serve: (input: ServeInput) => Promise<typeof server | undefined>,
  ): PrismaAppConfig => ({
    extensions: [
      {
        id: '@community/adapter',
        nodes: {
          web: {
            kind: 'build',
            assemble: async () => ({ dir: '/bundles/web', entry: 'x' }),
            serve,
          },
          api: { kind: 'build', assemble: async () => ({ dir: '/bundles/api', entry: 'x' }) },
        },
      },
    ],
    state: emptyConfig.state,
  });
  const root = () =>
    module('fixture-module', {}, ({ provision }) => {
      provision(makeService('web', { extension: '@community/adapter', type: 'web' }), {
        id: 'web',
      });
      provision(makeService('api', { extension: '@community/adapter', type: 'api' }), {
        id: 'api',
      });
      return {};
    });

  test('a service whose descriptor declares a dev server is recorded and not assembled', async () => {
    const events: AssembleEvent[] = [];

    const assembled = await assembleServices(
      Load(root()),
      devConfig(async () => server),
      CWD,
      undefined,
      (event) => events.push(event),
      { ...OPTIONS, devServers: true },
    );

    expect(assembled.devServers).toEqual({ 'fixture-module.web': server });
    expect(Object.keys(assembled.bundles)).toEqual(['fixture-module.api']);
    expect(events.map((e) => `${e.kind}:${e.address}`)).toEqual([
      'service-started:fixture-module.api',
      'service-assembled:fixture-module.api',
    ]);
  });

  test('the serve step receives the address and the config directory', async () => {
    const inputs: { address: string; configDirectory: string }[] = [];

    await assembleServices(
      Load(root()),
      devConfig(async ({ address, configDirectory }) => {
        inputs.push({ address, configDirectory });
        return server;
      }),
      CWD,
      undefined,
      undefined,
      { ...OPTIONS, devServers: true },
    );

    expect(inputs).toEqual([{ address: 'fixture-module.web', configDirectory: '/app' }]);
  });

  test('a serve step returning undefined assembles the service as before', async () => {
    const assembled = await assembleServices(
      Load(root()),
      devConfig(async () => undefined),
      CWD,
      undefined,
      undefined,
      { ...OPTIONS, devServers: true },
    );

    expect(assembled.devServers).toEqual({});
    expect(Object.keys(assembled.bundles).sort()).toEqual([
      'fixture-module.api',
      'fixture-module.web',
    ]);
  });

  test('without devServers every service is assembled and serve is never asked', async () => {
    let asked = false;
    const assembled = await assembleServices(
      Load(root()),
      devConfig(async () => {
        asked = true;
        return server;
      }),
      CWD,
      undefined,
      undefined,
      OPTIONS,
    );

    expect(asked).toBe(false);
    expect(assembled.devServers).toEqual({});
    expect(Object.keys(assembled.bundles).sort()).toEqual([
      'fixture-module.api',
      'fixture-module.web',
    ]);
  });

  test('a serve step that throws is DEV.DEV_SERVER_UNAVAILABLE naming the address and the message', async () => {
    const error = await assembleServices(
      Load(root()),
      devConfig(async () => {
        throw new Error('cannot find the `next` package from /app/web');
      }),
      CWD,
      undefined,
      undefined,
      { ...OPTIONS, devServers: true },
    ).catch((e: unknown) => e);

    if (!CliStructuredError.is(error)) throw new Error('expected a structured error');
    expect(error.code).toBe('DEV.DEV_SERVER_UNAVAILABLE');
    expect(error.message).toBe(
      'service "fixture-module.web" cannot run its dev server: cannot find the `next` package from /app/web',
    );
    expect(error.meta).toEqual({ address: 'fixture-module.web' });
  });
});
