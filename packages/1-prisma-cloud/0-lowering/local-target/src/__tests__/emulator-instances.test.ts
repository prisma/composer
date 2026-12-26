/**
 * The per-directory record of which Compute instance backs each service,
 * against a real Compute emulator in a temporary emulators directory.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContainerInstance } from '@internal/core/config';
import {
  computeClient,
  EMULATORS_DIR_ENV,
  ensureDaemon,
  stopDaemon,
} from '@internal/dev-emulators';
import { CliStructuredError } from '@internal/foundation/errors';
import { packageComputeArtifact } from '@internal/lowering/compute';
import { App, Deployment } from '@internal/prisma-provider';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { envStore } from '../app-files.ts';
import { ensureAppInstances } from '../app-instances.ts';
import { LocalAppProvider, LocalDeploymentProvider } from '../compute.ts';
import {
  type AppInstances,
  deleteAppInstances,
  EMULATOR_INSTANCES_FILE,
  readEmulatorInstances,
  type ServiceNodeInstance,
  withServiceAddresses,
} from '../emulator-instances.ts';

const APP = 'shared-app';
const QUOTES = `${APP}.quotes`;
const GATEWAY = `${APP}.gateway`;
const ADDRESSES = [QUOTES, GATEWAY];
const savedEmulatorsDir = process.env[EMULATORS_DIR_ENV];
let root: string;
let registryRoot: string;

const container: ContainerInstance = {
  input: { appName: APP, environment: 'dev' },
  serialize: () => 'x',
};

function devDirOf(directory: string, environment = 'dev'): string {
  return path.join(directory, '.prisma-composer', 'dev', environment);
}

function projectDir(name: string): { readonly directory: string; readonly devDir: string } {
  const directory = path.join(root, name);
  return { directory, devDir: devDirOf(directory) };
}

/** A packaged artifact whose service answers with its address, its working directory and `version`. */
function artifactFor(address: string, version: string): string {
  const bundleDir = fs.mkdtempSync(path.join(root, `bundle-${address}-`));
  fs.writeFileSync(
    path.join(bundleDir, 'main.js'),
    `export default { run: async (address) => {
  const port = Number(process.env['COMPOSER_' + address.replace(/[.-]/g, '_').toUpperCase() + '_PORT']);
  Bun.serve({ port, fetch: () => new Response(address + ' ' + process.cwd() + ' ${version}') });
} };
`,
  );
  fs.writeFileSync(path.join(bundleDir, 'server.js'), '');
  return packageComputeArtifact({ id: address, bundleDir, appEntry: 'server.js', address }).path;
}

function envEchoArtifactFor(
  address: string,
  names: readonly string[],
  inputDocument?: unknown,
): string {
  const bundleDir = fs.mkdtempSync(path.join(root, `bundle-${address}-`));
  fs.writeFileSync(
    path.join(bundleDir, 'main.js'),
    `export default { run: async (address) => {
  const port = Number(process.env['COMPOSER_' + address.replace(/[.-]/g, '_').toUpperCase() + '_PORT']);
  const names = ${JSON.stringify(names)};
  Bun.serve({ port, fetch: () => Response.json(Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))) });
} };
`,
  );
  fs.writeFileSync(path.join(bundleDir, 'server.js'), '');
  return packageComputeArtifact({
    id: address,
    bundleDir,
    appEntry: 'server.js',
    address,
    ...(inputDocument !== undefined ? { inputDocument } : {}),
  }).path;
}

/** A packaged artifact whose service exits before it listens. */
function crashingArtifactFor(address: string): string {
  const bundleDir = fs.mkdtempSync(path.join(root, `bundle-${address}-`));
  fs.writeFileSync(
    path.join(bundleDir, 'main.js'),
    'export default { run: async () => { process.exit(1); } };\n',
  );
  fs.writeFileSync(path.join(bundleDir, 'server.js'), '');
  return packageComputeArtifact({ id: address, bundleDir, appEntry: 'server.js', address }).path;
}

const reconcileInput = (id: string, news: Record<string, unknown>) =>
  ({
    id,
    fqn: id,
    instanceId: id,
    news,
    olds: undefined,
    output: undefined,
    session: undefined as never,
    bindings: [],
  }) as never;

async function deploy(
  devDir: string,
  address: string,
  version: string,
  artifactPath: string = artifactFor(address, version),
  forContainer: ContainerInstance = container,
): Promise<Deployment['Attributes']> {
  const provider = await Effect.runPromise(
    Deployment.Provider.pipe(
      Effect.provide(
        LocalDeploymentProvider({
          container: forContainer,
          devDir,
          plainVariableText: {},
          namedSecrets: {},
        }),
      ),
    ),
  );
  return Effect.runPromise(
    provider.reconcile(
      reconcileInput(`${address}-deployment`, {
        app: address,
        artifactPath,
      }),
    ),
  );
}

async function deploymentDiff(
  devDir: string,
  output: Deployment['Attributes'],
  props: { readonly olds?: unknown; readonly news?: unknown } = {},
): Promise<unknown> {
  const provider = await Effect.runPromise(
    Deployment.Provider.pipe(
      Effect.provide(
        LocalDeploymentProvider({
          container,
          devDir,
          plainVariableText: {},
          namedSecrets: {},
        }),
      ),
    ),
  );
  const diff = provider.diff;
  if (!diff) throw new Error('the local Deployment provider has no diff');
  const unchanged = { app: output.appId, triggers: { DB_URL: 'postgres://db' } };
  return Effect.runPromise(
    diff({ output, olds: props.olds ?? unchanged, news: props.news ?? unchanged } as never),
  );
}

async function appProvider(devDir: string) {
  return Effect.runPromise(
    App.Provider.pipe(
      Effect.provide(
        LocalAppProvider({
          container,
          devDir,
          plainVariableText: {},
          namedSecrets: {},
        }),
      ),
    ),
  );
}

/** The services' instances, ensured through the record as the emulators hook ensures them. */
async function ensureServiceInstances(
  forContainer: ContainerInstance,
  devDir: string,
  addresses: readonly string[],
) {
  const { portChanges } = await ensureAppInstances(
    { devDir, app: forContainer.input.appName, environment: forContainer.input.environment },
    addresses.map((address) => ({ address, kind: 'service' as const })),
  );
  return portChanges;
}

async function mappingOf(
  directory: string,
  app = APP,
  environment = 'dev',
): Promise<AppInstances | undefined> {
  return (await readEmulatorInstances(devDirOf(directory, environment)))?.apps[app];
}

async function nodeOf(directory: string, address: string, environment = 'dev') {
  const node = (await mappingOf(directory, APP, environment))?.nodes[address];
  if (node?.kind !== 'service') {
    throw new Error(`no service instance recorded for "${address}" in ${directory}`);
  }
  return node;
}

async function serviceNodes(
  directory: string,
  environment = 'dev',
): Promise<Record<string, ServiceNodeInstance>> {
  const nodes = (await mappingOf(directory, APP, environment))?.nodes ?? {};
  return Object.fromEntries(
    Object.entries(nodes).flatMap(([address, node]) =>
      node.kind === 'service' ? [[address, node]] : [],
    ),
  );
}

async function pidOf(id: string): Promise<number | undefined> {
  return (await computeClient().getInstance(id))?.pid;
}

describe('errors name services by address', () => {
  const nodes = [{ address: 'shop.quotes', instance: { id: 'svc_0123456789abcdef' } }];

  test('an instance id in a plain error becomes the service address, keeping the original as cause', () => {
    const original = new Error(
      'request failed (500): instance "svc_0123456789abcdef" exited (code 1) before it accepted connections',
    );

    const rewritten = withServiceAddresses(original, nodes);

    expect(rewritten).toBeInstanceOf(Error);
    expect((rewritten as Error).message).toBe(
      'request failed (500): service "shop.quotes" exited (code 1) before it accepted connections',
    );
    expect((rewritten as Error).cause).toBe(original);
  });

  test("the emulator's listens hint becomes the compute() option, alongside the address", () => {
    const original = new Error(
      'request failed (500): instance "svc_0123456789abcdef" did not accept connections on its port 3001 within 30s. If it never listens on its port, deploy it with listens: false.',
    );

    const rewritten = withServiceAddresses(original, nodes);

    expect((rewritten as Error).message).toBe(
      'request failed (500): service "shop.quotes" did not accept connections on its port 3001 within 30s. If it never listens on its port, declare it with compute({ listens: false }).',
    );
  });

  test('a structured error is left untouched', () => {
    const structured = new CliStructuredError(
      'DEV.EMULATOR_UNREACHABLE',
      'instance "svc_0123456789abcdef" unreachable',
    );

    expect(withServiceAddresses(structured, nodes)).toBe(structured);
  });
});

// Local dev does not support Windows, so neither do the tests that start a real Compute emulator.
describe.skipIf(process.platform === 'win32')('against a real Compute emulator', () => {
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-target-emulator-instances-'));
    registryRoot = path.join(root, 'emulators');
    process.env[EMULATORS_DIR_ENV] = registryRoot;
    const entry = fileURLToPath(import.meta.resolve('@internal/dev-emulators/compute-main'));
    await ensureDaemon('compute', entry, { registryRoot });
  });

  afterEach(async () => {
    await stopDaemon('compute', { registryRoot }).catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
    if (savedEmulatorsDir === undefined) delete process.env[EMULATORS_DIR_ENV];
    else process.env[EMULATORS_DIR_ENV] = savedEmulatorsDir;
  });

  describe('two directories running the same app', () => {
    test('each gets its own instances, and a deploy in one restarts nothing in the other', async () => {
      const a = projectDir('a');
      const b = projectDir('b');
      await Promise.all([
        ensureServiceInstances(container, a.devDir, ADDRESSES),
        ensureServiceInstances(container, b.devDir, ADDRESSES),
      ]);
      await Promise.all(
        [a, b].flatMap(({ devDir }) => ADDRESSES.map((address) => deploy(devDir, address, 'v1'))),
      );

      const nodesA = await serviceNodes(a.directory);
      const nodesB = await serviceNodes(b.directory);
      const ids = [...Object.values(nodesA), ...Object.values(nodesB)].map((n) => n.id);
      const ports = [...Object.values(nodesA), ...Object.values(nodesB)].map((n) => n.port);
      expect(new Set(ids).size).toBe(4);
      expect(new Set(ports).size).toBe(4);
      for (const [{ directory }, nodes] of [
        [a, nodesA],
        [b, nodesB],
      ] as const) {
        for (const [address, node] of Object.entries(nodes)) {
          const answer = await (await fetch(`http://localhost:${String(node.port)}`)).text();
          expect(answer).toStartWith(`${address} ${fs.realpathSync(directory)}`);
        }
      }

      const pidsA = await Promise.all(Object.values(nodesA).map((n) => pidOf(n.id)));
      await Promise.all(ADDRESSES.map((address) => deploy(b.devDir, address, 'v2')));

      expect(await Promise.all(Object.values(nodesA).map((n) => pidOf(n.id)))).toEqual(pidsA);
      const quotesB = await nodeOf(b.directory, QUOTES);
      expect(await (await fetch(`http://localhost:${String(quotesB.port)}`)).text()).toEndWith(
        ' v2',
      );
    }, 60_000);
  });

  describe('the values a deployment is given', () => {
    test('a plain marker takes its text from the plain platform variable texts, and a secret marker from the named secrets', async () => {
      const { directory, devDir } = projectDir('values');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const inputDocument = {
        from: { $platform: { name: 'EMAIL_FROM' } },
        key: { $platform: { name: 'API_KEY', secret: true } },
      };
      const names = ['EMAIL_FROM', 'API_KEY'];
      const provider = await Effect.runPromise(
        Deployment.Provider.pipe(
          Effect.provide(
            LocalDeploymentProvider({
              container,
              devDir,
              plainVariableText: {
                EMAIL_FROM: 'shop@example.com',
                API_KEY: 'plain',
              },
              namedSecrets: { API_KEY: 'sk_named', EMAIL_FROM: 'secret-from' },
            }),
          ),
        ),
      );

      await Effect.runPromise(
        provider.reconcile(
          reconcileInput(`${QUOTES}-deployment`, {
            app: QUOTES,
            artifactPath: envEchoArtifactFor(QUOTES, names, inputDocument),
          }),
        ),
      );

      const node = await nodeOf(directory, QUOTES);
      expect(await (await fetch(`http://localhost:${String(node.port)}`)).json()).toEqual({
        EMAIL_FROM: 'shop@example.com',
        API_KEY: 'sk_named',
      });
    }, 30_000);

    test("a deployment's environment is its variables and the platform variables its artifact's input document names, and nothing from env.json", async () => {
      const { directory, devDir } = projectDir('artifact-input');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      await envStore({ devDir, app: APP }).update(() => ({
        COMPOSER_SHARED_APP_QUOTES_INPUT: JSON.stringify({
          old: { $platform: { name: 'OLD_SECRET', secret: true } },
        }),
        COMPOSER_SHARED_APP_QUOTES_DB_URL: 'stale',
        COMPOSER_SHARED_APP_QUOTES_OLD_KEY: 'stale',
        API_URL: 'stale',
      }));
      const inputDocument = {
        key: { $platform: { name: 'API_KEY', secret: true } },
        from: { $platform: { name: 'EMAIL_FROM' } },
      };
      const names = [
        'API_KEY',
        'EMAIL_FROM',
        'UNREAD',
        'OLD_SECRET',
        'COMPOSER_SHARED_APP_QUOTES_INPUT',
        'COMPOSER_SHARED_APP_QUOTES_DB_URL',
        'COMPOSER_SHARED_APP_QUOTES_OLD_KEY',
        'API_URL',
      ];
      const provider = await Effect.runPromise(
        Deployment.Provider.pipe(
          Effect.provide(
            LocalDeploymentProvider({
              container,
              devDir,
              plainVariableText: { EMAIL_FROM: 'shop@example.com', UNREAD: 'not read' },
              namedSecrets: { API_KEY: 'sk_named', UNREAD: 'not read', OLD_SECRET: 'sk_old' },
            }),
          ),
        ),
      );

      await Effect.runPromise(
        provider.reconcile(
          reconcileInput(`${QUOTES}-deployment`, {
            app: QUOTES,
            artifactPath: envEchoArtifactFor(QUOTES, names, inputDocument),
            variables: { COMPOSER_SHARED_APP_QUOTES_DB_URL: Redacted.make('postgres://current') },
          }),
        ),
      );

      const node = await nodeOf(directory, QUOTES);
      expect(await (await fetch(`http://localhost:${String(node.port)}`)).json()).toEqual({
        API_KEY: 'sk_named',
        EMAIL_FROM: 'shop@example.com',
        UNREAD: null,
        OLD_SECRET: null,
        COMPOSER_SHARED_APP_QUOTES_INPUT: null,
        COMPOSER_SHARED_APP_QUOTES_DB_URL: 'postgres://current',
        COMPOSER_SHARED_APP_QUOTES_OLD_KEY: null,
        API_URL: null,
      });
    }, 30_000);
  });

  describe('reusing the recorded instances', () => {
    test('a recorded instance the emulator no longer has is re-created on its remembered port', async () => {
      const { directory, devDir } = projectDir('lost');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const before = await nodeOf(directory, QUOTES);
      await computeClient().deleteInstance(before.id);

      const changes = await ensureServiceInstances(container, devDir, [QUOTES]);

      const after = await nodeOf(directory, QUOTES);
      expect(after.id).not.toBe(before.id);
      expect(after.port).toBe(before.port);
      expect(changes).toEqual([]);
    });

    test('a remembered port another instance now holds gives a new port, reported as a change', async () => {
      const { directory, devDir } = projectDir('moved');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const before = await nodeOf(directory, QUOTES);
      await computeClient().deleteInstance(before.id);
      await computeClient().createInstance({ labels: {}, port: before.port });

      const changes = await ensureServiceInstances(container, devDir, [QUOTES]);

      const after = await nodeOf(directory, QUOTES);
      expect(after.port).not.toBe(before.port);
      expect(changes).toEqual([
        { kind: 'service', address: QUOTES, previous: before.port, given: after.port },
      ]);
    });

    test('a warm restart after a stop reuses the same instances and ports', async () => {
      const { directory, devDir } = projectDir('warm');
      await ensureServiceInstances(container, devDir, ADDRESSES);
      for (const address of ADDRESSES) await deploy(devDir, address, 'v1');
      const before = (await mappingOf(directory))?.nodes;
      const ids = Object.values(before ?? {}).map((n) => n.id);
      await computeClient().stopInstances(ids);

      const changes = await ensureServiceInstances(container, devDir, ADDRESSES);
      await computeClient().startInstances(ids);

      expect(changes).toEqual([]);
      expect((await mappingOf(directory))?.nodes).toEqual(before ?? {});
      for (const node of Object.values(before ?? {})) {
        expect((await computeClient().getInstance(node.id))?.status).toBe('running');
      }
    }, 30_000);

    test('a deployment whose instance was re-created is deployed again even when nothing changed', async () => {
      const { directory, devDir } = projectDir('redeploy');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const deployed = await deploy(devDir, QUOTES, 'v1');
      expect(await deploymentDiff(devDir, deployed)).toEqual({ action: 'noop' });

      await computeClient().deleteInstance((await nodeOf(directory, QUOTES)).id);
      await ensureServiceInstances(container, devDir, [QUOTES]);

      expect(await deploymentDiff(devDir, deployed)).toEqual({ action: 'update' });
    }, 30_000);

    test('an unchanged deployment is left alone although its app prop is unresolved while planning, and a changed trigger or artifact deploys again', async () => {
      const { devDir } = projectDir('unchanged');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const artifactPath = artifactFor(QUOTES, 'v1');
      const deployed = await deploy(devDir, QUOTES, 'v1', artifactPath);
      const olds = { app: deployed.appId, artifactPath, triggers: { DB_URL: 'postgres://db' } };
      const migrationDone = Output.map(Output.literal(deployed.appId), (appId) => appId);

      expect(
        await deploymentDiff(devDir, deployed, { olds, news: { ...olds, app: migrationDone } }),
      ).toEqual({ action: 'noop' });
      expect(
        await deploymentDiff(devDir, deployed, {
          olds,
          news: { ...olds, triggers: { DB_URL: 'postgres://other' } },
        }),
      ).toEqual({ action: 'update' });
      expect(
        await deploymentDiff(devDir, deployed, {
          olds,
          news: { ...olds, artifactPath: artifactFor(QUOTES, 'v2') },
        }),
      ).toEqual({ action: 'update' });
    }, 30_000);

    test("a deployment whose artifact is no longer unpacked in the app's folder is deployed again", async () => {
      const { devDir } = projectDir('unpacked');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const deployed = await deploy(devDir, QUOTES, 'v1');

      fs.rmSync(path.join(devDir, 'apps', APP, 'artifacts'), { recursive: true, force: true });

      expect(await deploymentDiff(devDir, deployed)).toEqual({ action: 'update' });
    }, 30_000);

    test("deleting a removed service's App deletes its instance and forgets it", async () => {
      const { directory, devDir } = projectDir('removed');
      await ensureServiceInstances(container, devDir, ADDRESSES);
      const quotes = await nodeOf(directory, QUOTES);
      const provider = await appProvider(devDir);

      await Effect.runPromise(provider.delete({ output: { name: QUOTES } } as never));

      expect(await computeClient().getInstance(quotes.id)).toBeUndefined();
      expect(Object.keys((await mappingOf(directory))?.nodes ?? {})).toEqual([GATEWAY]);
    });
  });

  test('the record is one JSON file in the dev directory, readable from the directory alone', async () => {
    const { directory, devDir } = projectDir('file');
    await ensureServiceInstances(container, devDir, [QUOTES]);

    const onDisk: unknown = JSON.parse(
      fs.readFileSync(path.join(devDir, EMULATOR_INSTANCES_FILE), 'utf8'),
    );
    const node = await nodeOf(directory, QUOTES);
    expect(onDisk).toEqual({
      formatVersion: 3,
      apps: { [APP]: { nodes: { [QUOTES]: node } } },
    });
    expect((await computeClient().getInstance(node.id))?.labels).toEqual({
      'composer.directory': directory,
      'composer.app': APP,
      'composer.environment': 'dev',
      'composer.address': QUOTES,
    });
    expect(await readEmulatorInstances(devDirOf(path.join(root, 'never-ran')))).toBeUndefined();
  });

  test('a single-app record written by an earlier version reads as that one app, its compute nodes as services under their full addresses', async () => {
    const { devDir } = projectDir('legacy');
    fs.mkdirSync(devDir, { recursive: true });
    const quotes = { id: 'svc_0123456789abcdef', port: 3999 };
    fs.writeFileSync(
      path.join(devDir, EMULATOR_INSTANCES_FILE),
      JSON.stringify({ app: APP, nodes: { quotes: { kind: 'compute', ...quotes } } }),
    );

    expect(await readEmulatorInstances(devDir)).toEqual({
      apps: { [APP]: { nodes: { [QUOTES]: { kind: 'service', ...quotes } } } },
    });
  });

  const WEB = 'other-app.web';
  const otherApp: ContainerInstance = {
    input: { appName: 'other-app', environment: 'dev' },
    serialize: () => 'x',
  };

  async function liveIds(ids: readonly string[]): Promise<string[]> {
    const live = await Promise.all(ids.map((id) => computeClient().getInstance(id)));
    return live.flatMap((instance) => (instance ? [instance.id] : []));
  }

  const inTest: ContainerInstance = {
    input: { appName: APP, environment: 'test' },
    serialize: () => 'x',
  };

  async function answer(port: number): Promise<string> {
    return (await fetch(`http://localhost:${String(port)}`)).text();
  }

  describe('other apps and environments in a directory', () => {
    test('running another app in the same environment stops nothing already running', async () => {
      const { directory, devDir } = projectDir('another-app');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      await deploy(devDir, QUOTES, 'v1');
      const quotes = await nodeOf(directory, QUOTES);

      await ensureServiceInstances(otherApp, devDir, [WEB]);
      await deploy(devDir, WEB, 'v1', undefined, otherApp);

      expect((await computeClient().getInstance(quotes.id))?.status).toBe('running');
      expect(await answer(quotes.port)).toEndWith(' v1');
    }, 30_000);

    test('the same app in another environment gets its own instances and ports, and both run at once', async () => {
      const directory = path.join(root, 'two-environments');
      const devDir = devDirOf(directory);
      const testDir = devDirOf(directory, 'test');
      await ensureServiceInstances(container, devDir, ADDRESSES);
      for (const address of ADDRESSES) await deploy(devDir, address, 'dev-v1');
      const inDev = await serviceNodes(directory);

      await ensureServiceInstances(inTest, testDir, ADDRESSES);
      for (const address of ADDRESSES) {
        await deploy(testDir, address, 'test-v1', undefined, inTest);
      }

      const all = [
        ...Object.values(inDev),
        ...Object.values(await serviceNodes(directory, 'test')),
      ];
      expect(new Set(all.map((n) => n.id)).size).toBe(4);
      expect(new Set(all.map((n) => n.port)).size).toBe(4);
      for (const node of Object.values(inDev)) {
        expect(await answer(node.port)).toEndWith(' dev-v1');
      }
      const testQuotes = await nodeOf(directory, QUOTES, 'test');
      expect(await answer(testQuotes.port)).toEndWith(' test-v1');
      expect((await computeClient().getInstance(testQuotes.id))?.labels).toMatchObject({
        'composer.environment': 'test',
      });
    }, 60_000);
  });

  describe('--fresh', () => {
    test("deletes the app's instances and entry, and leaves another app's and another environment's alone", async () => {
      const { directory, devDir } = projectDir('fresh');
      await ensureServiceInstances(otherApp, devDir, [WEB]);
      await ensureServiceInstances(container, devDir, ADDRESSES);
      await ensureServiceInstances(inTest, devDirOf(directory, 'test'), ADDRESSES);
      const mine = Object.values((await mappingOf(directory))?.nodes ?? {}).map((n) => n.id);
      const theirs = await mappingOf(directory, 'other-app');
      const inTestEnvironment = await mappingOf(directory, APP, 'test');

      await deleteAppInstances({ devDir, app: APP, environment: 'dev' });

      expect(await liveIds(mine)).toEqual([]);
      expect(await mappingOf(directory)).toBeUndefined();
      expect(await mappingOf(directory, 'other-app')).toEqual(theirs);
      const web = theirs?.nodes[WEB];
      expect(await liveIds(web ? [web.id] : [])).toEqual(web ? [web.id] : []);
      expect(await mappingOf(directory, APP, 'test')).toEqual(inTestEnvironment);
      const testIds = Object.values(inTestEnvironment?.nodes ?? {}).map((n) => n.id);
      expect(await liveIds(testIds)).toEqual(testIds);
    });
  });

  describe("the App provider's diff", () => {
    async function reconcileApp(devDir: string, address: string): Promise<App['Attributes']> {
      const provider = await appProvider(devDir);
      return Effect.runPromise(
        provider.reconcile(
          reconcileInput(address, {
            project: 'local',
            displayName: address.slice(address.indexOf('.') + 1),
          }),
        ),
      );
    }

    async function appDiff(devDir: string, output: App['Attributes']): Promise<unknown> {
      const diff = (await appProvider(devDir)).diff;
      if (!diff) throw new Error('the local App provider has no diff');
      return Effect.runPromise(diff({ output } as never));
    }

    test('asks for an update when the re-created instance got another port', async () => {
      const { directory, devDir } = projectDir('app-moved');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const before = await reconcileApp(devDir, QUOTES);
      const recorded = await nodeOf(directory, QUOTES);
      await computeClient().deleteInstance(recorded.id);
      await computeClient().createInstance({ labels: {}, port: recorded.port });
      await ensureServiceInstances(container, devDir, [QUOTES]);

      expect(await appDiff(devDir, before)).toEqual({ action: 'update' });
      const after = await reconcileApp(devDir, QUOTES);
      expect(after.appEndpointDomain).toBe(
        `http://localhost:${String((await nodeOf(directory, QUOTES)).port)}`,
      );
      expect(after.appEndpointDomain).not.toBe(before.appEndpointDomain);
    });

    test('asks for nothing when the re-created instance kept its port', async () => {
      const { directory, devDir } = projectDir('app-kept');
      await ensureServiceInstances(container, devDir, [QUOTES]);
      const before = await reconcileApp(devDir, QUOTES);
      await computeClient().deleteInstance((await nodeOf(directory, QUOTES)).id);
      await ensureServiceInstances(container, devDir, [QUOTES]);

      expect(await appDiff(devDir, before)).toBeUndefined();
    });
  });

  describe('errors name services by address', () => {
    test('a deployed service that exits before it listens fails naming its address', async () => {
      const { devDir } = projectDir('crash');
      await ensureServiceInstances(container, devDir, [QUOTES]);

      const failure = await deploy(devDir, QUOTES, 'v1', crashingArtifactFor(QUOTES)).then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );

      expect(failure).toContain(
        `service "${QUOTES}" exited (code 1) before it accepted connections`,
      );
      expect(failure).not.toContain('instance "svc_');
    }, 30_000);
  });
});
