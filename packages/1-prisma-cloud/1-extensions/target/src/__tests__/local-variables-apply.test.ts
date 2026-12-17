/** The variables each service gets under `prisma dev`, from its deployment when it runs its artifact and from `env.json` when it runs a dev server: the real Alchemy apply engine, the extension's local providers and a real Compute emulator. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependency, string } from '@internal/core';
import type { LowerContext } from '@internal/core/deploy';
import { EMULATORS_DIR_ENV, ensureDaemon, stopDaemon } from '@internal/dev-emulators';
import { deleteAppInstances, envStore, nodeInstancesOf } from '@internal/local-target';
import { runScratch, scratchStack } from '@internal/prisma-provider/testing';
import * as Effect from 'effect/Effect';
import { compute } from '../compute.ts';
import { computeDescriptor } from '../descriptors/compute.ts';
import { localTargetDescriptor } from '../local-target/descriptor.ts';
import { urlVariable } from '../url-variable.ts';

const APP = 'mixed';
const ENVIRONMENT = 'dev';
const savedEmulatorsDir = process.env[EMULATORS_DIR_ENV];

type Runs = 'its artifact' | 'a dev server';
interface App {
  readonly services: Readonly<Record<string, Runs>>;
  /** What every service reads from its `billing` dependency. */
  readonly billingUrl?: string;
  /** Publishes each service's URL as a template variable. Off for an app written in code. */
  readonly template?: boolean;
}

const READ_BY_TEST = ['API_URL', 'WEB_URL', 'COMPOSER_MIXED_API_BILLING_URL'];
const ECHO = `Response.json(Object.fromEntries(${JSON.stringify(READ_BY_TEST)}.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])))`;
const ARTIFACT_MAIN = `export default { run: async (address) => {
  const port = Number(process.env['COMPOSER_' + address.replace(/[.-]/g, '_').toUpperCase() + '_PORT']);
  Bun.serve({ port, fetch: () => ${ECHO} });
} };
`;
const DEV_SERVER = `Bun.serve({ port: Number(process.env['PORT']), fetch: () => ${ECHO} });\n`;

const node = compute({
  name: 'service',
  deps: {
    billing: dependency({
      type: 'rpc',
      connection: { params: { url: string() }, hydrate: (v) => v },
    }),
  },
  build: {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///app/service.ts',
    entry: 'server.js',
  },
});
const descriptor = computeDescriptor(() => ({ workspaceId: '', providerParams: new Map() }));

describe.skipIf(process.platform === 'win32')('variables under prisma dev', () => {
  let root: string;
  let devDir: string;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-variables-')));
    process.env[EMULATORS_DIR_ENV] = path.join(root, 'emulators');
    const entry = fileURLToPath(import.meta.resolve('@internal/dev-emulators/compute-main'));
    await ensureDaemon('compute', entry, { registryRoot: path.join(root, 'emulators') });
    devDir = path.join(root, '.prisma-composer', 'dev', ENVIRONMENT);
    fs.mkdirSync(path.join(root, 'bundle'));
    fs.writeFileSync(path.join(root, 'bundle', 'main.js'), ARTIFACT_MAIN);
    fs.writeFileSync(path.join(root, 'bundle', 'server.js'), '');
    fs.writeFileSync(path.join(root, 'dev-server.js'), DEV_SERVER);
  }, 60_000);

  afterEach(async () => {
    await deleteAppInstances({ devDir, app: APP, environment: ENVIRONMENT }).catch(() => undefined);
    await stopDaemon('compute', { registryRoot: path.join(root, 'emulators') }).catch(
      () => undefined,
    );
    fs.rmSync(root, { recursive: true, force: true });
    if (savedEmulatorsDir === undefined) delete process.env[EMULATORS_DIR_ENV];
    else process.env[EMULATORS_DIR_ENV] = savedEmulatorsDir;
  });

  function program({ services, billingUrl = 'http://billing', template = true }: App) {
    return Effect.gen(function* () {
      const provisioned = new Map<string, unknown>();
      const application = {
        projectId: 'local',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: true,
      };
      const graph = {
        root: { id: APP },
        inputBindings: [],
        edges: [],
        nodes: template
          ? Object.keys(services).map((service) => ({
              id: `${APP}.${service}Url`,
              node: urlVariable({
                id: `${service}Url`,
                name: `${service.toUpperCase()}_URL`,
                service,
              }),
            }))
          : [],
      };
      const contexts = Object.entries(services).map(([service, runs]) => {
        const address = `${APP}.${service}`;
        const ctx = {
          id: address,
          address,
          node,
          graph,
          application,
          lowered: new Map(),
          services: provisioned,
          opts: {},
        } as unknown as LowerContext;
        return { address, runs, ctx };
      });
      const handles = [];
      for (const entry of contexts) {
        const handle = yield* descriptor.provision(entry.ctx);
        provisioned.set(entry.address, handle);
        handles.push({ ...entry, handle });
      }
      for (const { address, runs, ctx, handle } of handles) {
        const serialized = yield* descriptor.serialize(ctx, handle, {
          service: { port: 3000 },
          inputs: { billing: { url: billingUrl } },
        });
        if (runs === 'a dev server') {
          yield* descriptor.reserve?.(ctx, handle, serialized) ?? Effect.die('no reserve');
          continue;
        }
        const artifact = yield* descriptor.package(
          ctx,
          { assembled: { dir: path.join(root, 'bundle'), entry: 'server.js' }, address },
          serialized,
        );
        yield* descriptor.deploy(ctx, handle, artifact, serialized);
      }
    }) as Effect.Effect<void>;
  }

  /** Converges as `prisma dev` does: the deploy, then the dev servers. Returns what each service reads from its environment. */
  async function session() {
    const target = localTargetDescriptor();
    const container = await target.container.ensure({ appName: APP, environment: ENVIRONMENT });
    const providers = target.providers({
      container,
      devDir,
      plainVariableText: {},
      namedSecrets: {},
    });
    const stack = scratchStack({ providers, dev: false }, APP);
    return async (app: App) => {
      await runScratch(stack.deploy(program(app)));
      const attachment = await target.attach({ container, devDir });
      for (const [service, runs] of Object.entries(app.services)) {
        if (runs !== 'a dev server') continue;
        await attachment.serve?.({
          address: `${APP}.${service}`,
          node,
          server: { cwd: root, argv: () => ['bun', 'dev-server.js'], display: 'dev-server' },
          configuration: {},
          secrets: {},
        });
      }
      const nodes = await nodeInstancesOf(
        { devDir, app: APP, environment: ENVIRONMENT },
        'service',
      );
      const urls = Object.fromEntries(
        nodes.map(({ address, instance }) => [
          address.slice(APP.length + 1),
          `http://localhost:${String(instance.port)}`,
        ]),
      );
      const reads: Record<string, unknown> = {};
      for (const service of Object.keys(app.services)) {
        reads[service] = await (await fetch(String(urls[service]))).json();
      }
      return {
        urls,
        reads,
        stored: Object.keys(await envStore(devDir).read()).sort(),
        resourceTypes: new Set(
          Object.values(stack.stored[stack.name]?.[stack.stage] ?? {}).map(
            ({ resourceType }) => resourceType,
          ),
        ),
      };
    };
  }

  test('a service that runs its artifact and one that runs a dev server both get the template variables, and only the second uses env.json', async () => {
    const converge = await session();

    const { urls, reads, stored, resourceTypes } = await converge({
      services: { api: 'its artifact', web: 'a dev server' },
    });

    expect(resourceTypes).toEqual(
      new Set(['Prisma.App', 'Prisma.Deployment', 'Prisma.EnvironmentVariable']),
    );
    const template = { API_URL: urls['api'], WEB_URL: urls['web'] };
    expect(reads).toEqual({
      api: { ...template, COMPOSER_MIXED_API_BILLING_URL: 'http://billing' },
      web: template,
    });
    expect(stored).toEqual([
      'API_URL',
      'COMPOSER_MIXED_WEB_BILLING_URL',
      'COMPOSER_MIXED_WEB_PORT',
      'WEB_URL',
    ]);
  }, 60_000);

  test('services that switch kinds keep every variable', async () => {
    const converge = await session();
    const before = await converge({ services: { api: 'its artifact', web: 'a dev server' } });

    const after = await converge({ services: { api: 'a dev server', web: 'its artifact' } });

    expect(after.reads).toEqual(before.reads);
    expect(after.stored).toEqual([
      'API_URL',
      'COMPOSER_MIXED_API_BILLING_URL',
      'COMPOSER_MIXED_API_PORT',
      'WEB_URL',
    ]);
  }, 60_000);

  test('removing one of two dev servers keeps the template variables the other reads', async () => {
    const converge = await session();
    await converge({ services: { api: 'a dev server', web: 'a dev server' } });

    const { urls, reads, stored } = await converge({ services: { api: 'a dev server' } });

    expect(reads).toEqual({
      api: { API_URL: urls['api'], COMPOSER_MIXED_API_BILLING_URL: 'http://billing' },
    });
    expect(stored).toEqual([
      'API_URL',
      'COMPOSER_MIXED_API_BILLING_URL',
      'COMPOSER_MIXED_API_PORT',
    ]);
  }, 60_000);

  test('when the last dev server goes, env.json is empty and the service that runs its artifact keeps its variables', async () => {
    const converge = await session();
    await converge({ services: { api: 'its artifact', web: 'a dev server' } });

    const { urls, reads, stored } = await converge({ services: { api: 'its artifact' } });

    expect(reads).toEqual({
      api: { API_URL: urls['api'], COMPOSER_MIXED_API_BILLING_URL: 'http://billing' },
    });
    expect(stored).toEqual([]);
  }, 60_000);

  test('a changed value reaches a running artifact', async () => {
    const converge = await session();
    await converge({ services: { api: 'its artifact' } });

    const { reads } = await converge({
      services: { api: 'its artifact' },
      billingUrl: 'http://changed',
    });

    expect(reads['api']).toMatchObject({ COMPOSER_MIXED_API_BILLING_URL: 'http://changed' });
  }, 60_000);

  test('an app written in code gets no template variable', async () => {
    const converge = await session();

    const { reads, stored } = await converge({
      services: { api: 'its artifact', web: 'a dev server' },
      template: false,
    });

    expect(reads).toEqual({
      api: { COMPOSER_MIXED_API_BILLING_URL: 'http://billing' },
      web: {},
    });
    expect(stored).toEqual(['COMPOSER_MIXED_WEB_BILLING_URL', 'COMPOSER_MIXED_WEB_PORT']);
  }, 60_000);
});
