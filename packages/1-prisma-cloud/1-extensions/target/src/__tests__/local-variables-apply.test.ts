/** The variables each service gets under `prisma dev`, from its deployment when it runs its artifact and from `env.json` when it runs a dev server: the real Alchemy apply engine, the extension's local providers and a real Compute emulator. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependency, string } from '@internal/core';
import type { LowerContext } from '@internal/core/deploy';
import {
  computeClient,
  EMULATORS_DIR_ENV,
  ensureDaemon,
  stopDaemon,
} from '@internal/dev-emulators';
import * as RealLocalTarget from '@internal/local-target';
import {
  deleteAppInstances,
  EMULATOR_INSTANCES_FILE,
  envStore,
  movePreEnvironmentDevState,
  nodeInstancesOf,
  readEmulatorInstances,
  readOrCreateFingerprintKey,
} from '@internal/local-target';
import { runScratch, scratchStack } from '@internal/prisma-provider/testing';
import * as Effect from 'effect/Effect';
import { compute } from '../compute.ts';
import { computeDescriptor } from '../descriptors/compute.ts';
import { urlVariable } from '../url-variable.ts';
import { scopedFakes } from './scoped-fakes.ts';

const COMPUTE_ENTRY = fileURLToPath(import.meta.resolve('@internal/dev-emulators/compute-main'));
const fake = scopedFakes();
// `--fresh` starts the emulators from the published package, which this package's tests don't build.
mock.module('@internal/local-target', () => ({
  ...RealLocalTarget,
  resolvePackageEntry: fake(RealLocalTarget.resolvePackageEntry, () => COMPUTE_ENTRY),
}));
const { localTargetDescriptor } = await import('../local-target/descriptor.ts');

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
    await ensureDaemon('compute', COMPUTE_ENTRY, { registryRoot: path.join(root, 'emulators') });
    devDir = path.join(root, '.prisma-composer', 'dev', ENVIRONMENT);
    fs.mkdirSync(path.join(root, 'bundle'));
    fs.writeFileSync(path.join(root, 'bundle', 'main.js'), ARTIFACT_MAIN);
    fs.writeFileSync(path.join(root, 'bundle', 'server.js'), '');
    fs.writeFileSync(path.join(root, 'dev-server.js'), DEV_SERVER);
  }, 60_000);

  afterEach(async () => {
    for (const app of Object.keys((await readEmulatorInstances(devDir))?.apps ?? {})) {
      await deleteAppInstances({ devDir, app, environment: ENVIRONMENT }).catch(() => undefined);
    }
    await stopDaemon('compute', { registryRoot: path.join(root, 'emulators') }).catch(
      () => undefined,
    );
    fs.rmSync(root, { recursive: true, force: true });
    if (savedEmulatorsDir === undefined) delete process.env[EMULATORS_DIR_ENV];
    else process.env[EMULATORS_DIR_ENV] = savedEmulatorsDir;
  });

  function program(
    appName: string,
    { services, billingUrl = 'http://billing', template = true }: App,
  ) {
    return Effect.gen(function* () {
      const provisioned = new Map<string, unknown>();
      const application = {
        projectId: 'local',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: true,
      };
      const graph = {
        root: { id: appName },
        inputBindings: [],
        edges: [],
        nodes: template
          ? Object.keys(services).map((service) => ({
              id: `${appName}.${service}Url`,
              node: urlVariable({ service }),
            }))
          : [],
      };
      const contexts = Object.entries(services).map(([service, runs]) => {
        const address = `${appName}.${service}`;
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

  /** Starts the app as `prisma dev` does: the deploy, then the services that run their artifact, then the dev servers. Returns what each service reads from its environment, and what the run changed. */
  async function session(appName = APP) {
    const scope = { devDir, app: appName, environment: ENVIRONMENT };
    const target = localTargetDescriptor();
    const container = await target.container.ensure({ appName, environment: ENVIRONMENT });
    const providers = target.providers({
      container,
      devDir,
      plainVariableText: {},
      namedSecrets: {},
    });
    const stack = scratchStack({ providers, dev: false }, appName);
    const converge = async (app: App) => {
      const { resources } = await runScratch(stack.plan(program(appName, app)));
      const changed = Object.entries(resources).flatMap(([id, { action }]) =>
        action === 'noop' ? [] : [id],
      );
      await runScratch(stack.deploy(program(appName, app)));
      const attachment = await target.attach({ container, devDir });
      await attachment.startServices();
      // Together, as `prisma dev` starts dev servers that don't depend on each other.
      const restarted = (
        await Promise.all(
          Object.entries(app.services).map(async ([service, runs]) => {
            if (runs !== 'a dev server') return [];
            const served = await attachment.serve?.({
              address: `${appName}.${service}`,
              node,
              server: { cwd: root, argv: () => ['bun', 'dev-server.js'], display: 'dev-server' },
              configuration: {},
              secrets: {},
            });
            return served?.restarted ? [service] : [];
          }),
        )
      ).flat();
      const nodes = await nodeInstancesOf(scope, 'service');
      const urls = Object.fromEntries(
        nodes.map(({ address, instance }) => [
          address.slice(appName.length + 1),
          `http://localhost:${String(instance.port)}`,
        ]),
      );
      const reads: Record<string, unknown> = {};
      for (const service of Object.keys(app.services)) {
        reads[service] = await (await fetch(String(urls[service]))).json();
      }
      return {
        urls,
        ids: Object.fromEntries(
          nodes.map(({ address, instance }) => [address.slice(appName.length + 1), instance.id]),
        ),
        reads,
        changed,
        restarted,
        stored: Object.keys(await envStore(scope).read()).sort(),
        resourceTypes: new Set(
          Object.values(stack.stored[stack.name]?.[stack.stage] ?? {}).map(
            ({ resourceType }) => resourceType,
          ),
        ),
      };
    };
    return Object.assign(converge, {
      stop: async () => (await target.attach({ container, devDir })).stopApp(),
      /** What `--fresh` deletes. Its Alchemy state is this session's own, so the start after it needs a new session. */
      fresh: async () => {
        const cwd = spyOn(process, 'cwd').mockReturnValue(root);
        try {
          await target.teardown?.({ container, environment: ENVIRONMENT });
        } finally {
          cwd.mockRestore();
        }
      },
    });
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

  test('stopped services start again, those that run their artifact and those that run a dev server', async () => {
    const converge = await session();
    const app: App = { services: { api: 'its artifact', web: 'a dev server' } };
    const before = await converge(app);
    await converge.stop();

    const after = await converge(app);

    expect(after.changed).toEqual([]);
    expect(after.reads).toEqual(before.reads);
    expect(after.ids).toEqual(before.ids);
  }, 60_000);

  test('a stopped service that last ran a dev server starts its artifact, also when its deployment is unchanged in the deploy state', async () => {
    const converge = await session();
    const app: App = { services: { api: 'its artifact' } };
    const before = await converge(app);
    // Another session's dev server, which this session's deploy state knows nothing about.
    await computeClient().putDeployment(String(before.ids['api']), {
      command: { cwd: root, argv: ['bun', 'dev-server.js'] },
      env: {
        PORT: new URL(String(before.urls['api'])).port,
        PATH: process.env['PATH'] ?? '',
      },
      listens: true,
    });
    await converge.stop();

    const after = await converge(app);

    expect(after.reads).toEqual(before.reads);
    const instance = await computeClient().getInstance(String(after.ids['api']));
    expect(instance?.status).toBe('running');
    expect(instance?.command).toBeUndefined();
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

  describe('two apps run from one directory', () => {
    const DEV_SERVER_APP: App = { services: { web: 'a dev server' } };
    const MIXED_APP: App = { services: { api: 'its artifact', web: 'a dev server' } };

    const appDir = (app: string) => path.join(devDir, 'apps', app);

    /** Every file under `dir`, with its contents. */
    const filesIn = (dir: string): Record<string, string> =>
      fs.existsSync(dir)
        ? Object.fromEntries(
            fs
              .readdirSync(dir, { recursive: true, withFileTypes: true })
              .filter((entry) => entry.isFile())
              .map((entry) => path.join(entry.parentPath, entry.name))
              .map((file) => [path.relative(dir, file), fs.readFileSync(file, 'utf8')]),
          )
        : {};

    function writeFile(file: string, contents: string): void {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    }

    test('started in turn, with nothing edited, each app always gets its own values', async () => {
      const a = await session('a');
      const b = await session('b');
      const firstOfA = await a(DEV_SERVER_APP);
      await a.stop();
      const firstOfB = await b(DEV_SERVER_APP);
      await b.stop();

      const againA = await a(DEV_SERVER_APP);
      await a.stop();
      const againB = await b(DEV_SERVER_APP);

      expect(firstOfA.reads).toEqual({ web: { WEB_URL: firstOfA.urls['web'] } });
      expect(firstOfB.reads).toEqual({ web: { WEB_URL: firstOfB.urls['web'] } });
      expect(firstOfA.urls['web']).not.toBe(firstOfB.urls['web']);
      expect(againA.reads).toEqual(firstOfA.reads);
      expect(againB.reads).toEqual(firstOfB.reads);
      expect(againA.changed).toEqual([]);
      expect(againB.changed).toEqual([]);
    }, 60_000);

    test('an app edited after the other one ran gets its own values', async () => {
      const a = await session('a');
      const b = await session('b');
      const first = await a(DEV_SERVER_APP);
      await a.stop();
      await b(DEV_SERVER_APP);
      await b.stop();

      const edited = await a({ ...DEV_SERVER_APP, billingUrl: 'http://changed' });

      expect(edited.reads).toEqual(first.reads);
      expect(await envStore({ devDir, app: 'a' }).read()).toMatchObject({
        COMPOSER_A_WEB_BILLING_URL: 'http://changed',
      });
    }, 60_000);

    test('an app applied again while the other one runs keeps its own values, and restarts nothing', async () => {
      const a = await session('a');
      const b = await session('b');
      const firstOfA = await a(MIXED_APP);

      const firstOfB = await b(MIXED_APP);
      const againA = await a(MIXED_APP);

      const own = ({ urls }: typeof firstOfA) => ({ API_URL: urls['api'], WEB_URL: urls['web'] });
      expect(firstOfB.reads).toEqual({ api: own(firstOfB), web: own(firstOfB) });
      expect(againA.reads).toEqual({ api: own(firstOfA), web: own(firstOfA) });
      expect(againA.changed).toEqual([]);
      expect(againA.restarted).toEqual([]);
    }, 60_000);

    test("--fresh on one app deletes its files and leaves the other's, running or not yet recorded", async () => {
      const a = await session('a');
      const b = await session('b');
      const firstOfA = await a(MIXED_APP);
      const firstOfB = await b(MIXED_APP);
      for (const app of ['a', 'b', 'unrecorded']) {
        await readOrCreateFingerprintKey({ devDir, app });
        writeFile(path.join(devDir, 'buckets', app, 'uploads', 'object.txt'), app);
      }
      const filesOf = (app: string) => ({
        own: filesIn(appDir(app)),
        objects: filesIn(path.join(devDir, 'buckets', app)),
      });
      const before = { a: filesOf('a'), unrecorded: filesOf('unrecorded') };
      const [api] = (
        await nodeInstancesOf({ devDir, app: 'a', environment: ENVIRONMENT }, 'service')
      ).filter(({ address }) => address === 'a.api');
      const pidOfApi = async () => (await computeClient().getInstance(api?.instance.id ?? ''))?.pid;
      const pid = await pidOfApi();

      await b.fresh();

      expect(Object.keys(before.a.own).map((file) => file.split(path.sep)[0])).toEqual(
        expect.arrayContaining(['artifacts', 'env.json', 'fingerprint.key']),
      );
      expect({ a: filesOf('a'), unrecorded: filesOf('unrecorded') }).toEqual(before);
      expect(fs.existsSync(appDir('b'))).toBe(false);
      expect(fs.existsSync(path.join(devDir, 'buckets', 'b'))).toBe(false);
      expect(Object.keys((await readEmulatorInstances(devDir))?.apps ?? {})).toEqual(['a']);
      await expect(fetch(String(firstOfB.urls['api']))).rejects.toThrow();

      const againA = await a(MIXED_APP);
      expect(againA.reads).toEqual(firstOfA.reads);
      expect(againA.urls).toEqual(firstOfA.urls);
      expect(againA.changed).toEqual([]);
      expect(againA.restarted).toEqual([]);
      expect(pid).toBeNumber();
      expect(await pidOfApi()).toBe(pid);
    }, 60_000);

    /** Puts an app's files where an earlier release kept them, shared by every app in the environment. */
    function asEarlierRelease(app: string, sharedEnv: Record<string, string> | undefined): void {
      fs.renameSync(path.join(appDir(app), 'artifacts'), path.join(devDir, 'artifacts'));
      fs.rmSync(path.join(devDir, 'apps'), { recursive: true });
      if (sharedEnv !== undefined) {
        writeFile(path.join(devDir, 'env.json'), JSON.stringify(sharedEnv));
      }
    }

    const VALUES_OF_B = { WEB_URL: 'http://b-web', API_URL: 'http://b-api' };

    for (const [state, sharedEnv] of [
      ["holds the other app's values", VALUES_OF_B],
      ['is missing', undefined],
    ] as const) {
      test(`the first start after the upgrade gives an app its own values when the shared env.json ${state}`, async () => {
        const a = await session('a');
        const before = await a(MIXED_APP);
        await a.stop();
        asEarlierRelease('a', sharedEnv);
        const leftBehind = filesIn(devDir);

        const after = await a(MIXED_APP);

        expect(after.reads).toEqual(before.reads);
        expect(after.urls).toEqual(before.urls);
        expect(after.ids).toEqual(before.ids);
        expect(filesIn(devDir)).toMatchObject(leftBehind);
      }, 60_000);
    }

    test('the first start after an upgrade from a release with one copy per directory gives an app its own values', async () => {
      const a = await session('a');
      const before = await a(MIXED_APP);
      await a.stop();
      asEarlierRelease('a', VALUES_OF_B);
      const shared = path.dirname(devDir);
      const apps = (await readEmulatorInstances(devDir))?.apps;
      for (const entry of ['env.json', 'artifacts']) {
        fs.renameSync(path.join(devDir, entry), path.join(shared, entry));
      }
      fs.rmSync(devDir, { recursive: true });
      writeFile(
        path.join(shared, EMULATOR_INSTANCES_FILE),
        JSON.stringify({ formatVersion: 2, current: 'a', apps }),
      );

      movePreEnvironmentDevState(root);
      const after = await a(MIXED_APP);

      expect(after.reads).toEqual(before.reads);
      expect(after.urls).toEqual(before.urls);
      expect(after.ids).toEqual(before.ids);
    }, 60_000);

    test("the first start after the upgrade never runs a dev server with the other app's values, which the emulator still stores for it", async () => {
      const a = await session('a');
      const before = await a(DEV_SERVER_APP);
      const { port } = new URL(String(before.urls['web']));
      await computeClient().putDeployment(String(before.ids['web']), {
        command: { cwd: root, argv: ['bun', 'dev-server.js'] },
        env: { ...VALUES_OF_B, PORT: port, PATH: process.env['PATH'] ?? '' },
        listens: true,
      });
      expect(await (await fetch(String(before.urls['web']))).json()).toEqual(VALUES_OF_B);
      await a.stop();
      fs.rmSync(path.join(devDir, 'apps'), { recursive: true });
      writeFile(path.join(devDir, 'env.json'), JSON.stringify(VALUES_OF_B));
      const boots = path.join(root, 'boots.txt');
      fs.writeFileSync(
        path.join(root, 'dev-server.js'),
        `require('node:fs').appendFileSync(${JSON.stringify(boots)}, process.env['WEB_URL'] + '\\n');
if (process.env['WEB_URL'] === ${JSON.stringify(VALUES_OF_B.WEB_URL)}) process.exit(1);
${DEV_SERVER}`,
      );

      const after = await a(DEV_SERVER_APP);

      expect(after.reads).toEqual(before.reads);
      expect(after.urls).toEqual(before.urls);
      expect(after.ids).toEqual(before.ids);
      expect(fs.readFileSync(boots, 'utf8')).toBe(`${String(before.urls['web'])}\n`);
    }, 60_000);

    test('a missing and an altered value are put right by the next start, and the one after updates nothing', async () => {
      const a = await session('a');
      const app: App = { services: { api: 'a dev server', web: 'a dev server' } };
      const before = await a(app);
      const store = envStore({ devDir, app: 'a' });
      const values = await store.read();
      await store.update(({ API_URL: _missing, ...rest }) => ({
        ...rest,
        WEB_URL: 'http://altered',
      }));

      const repaired = await a(app);

      expect(repaired.changed).toHaveLength(2);
      expect(repaired.reads).toEqual(before.reads);
      expect(await store.read()).toEqual(values);
      const next = await a(app);
      expect(next.changed).toEqual([]);
      expect(next.restarted).toEqual([]);
    }, 60_000);

    test('a value that is right in env.json and changed in the app is still updated', async () => {
      const a = await session('a');
      await a(DEV_SERVER_APP);

      const { changed } = await a({ ...DEV_SERVER_APP, billingUrl: 'http://changed' });

      expect(changed).toHaveLength(1);
      expect(await envStore({ devDir, app: 'a' }).read()).toMatchObject({
        COMPOSER_A_WEB_BILLING_URL: 'http://changed',
      });
    }, 60_000);
  });
});
