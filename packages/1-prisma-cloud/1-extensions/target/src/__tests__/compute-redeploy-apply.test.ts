// A producer and a consumer that reads its url, deployed twice under the real Alchemy apply engine and the real `Prisma.App`, `Prisma.Deployment` and `Prisma.EnvironmentVariable` providers, against a fake Management API.
import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as Prisma from '@alchemy.run/prisma';
import { dependency, string } from '@internal/core';
import type { LowerContext } from '@internal/core/deploy';
import type { CommandsBuildAdapter } from '@internal/lowering/compute';
import {
  data,
  fakeManagementApi,
  page,
  runScratch,
  scratchStack,
} from '@internal/lowering/scratch-stack';
import * as Provider from 'alchemy/Provider';
import { encodeState } from 'alchemy/State/StateEncoding';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { compute } from '../compute.ts';
import { computeDescriptor } from '../descriptors/compute.ts';
import { templateVariablesDescriptor } from '../descriptors/template-variables.ts';
import { ReleaseProvider } from '../release-resource.ts';
import { urlVariable } from '../url-variable.ts';

const PROJECT_ID = 'proj_1';
const BRANCH_ID = 'br_default';
const CREATED_AT = '2026-11-20T00:00:00.000Z';

interface FakePlatform {
  readonly services: Map<string, Record<string, unknown>>;
  readonly deployments: Map<string, Record<string, unknown>>;
  // A deleted deployment stays listed.
  readonly created: unknown[];
  readonly variables: Map<string, Record<string, unknown>>;
  readonly values: Map<string, unknown>;
  readonly events: string[];
  // While set, the producer's deployment create waits until the consumer's arrives, so a consumer that does not wait for its producer is created first.
  authCreateWaitsForWeb: Deferred.Deferred<void> | undefined;
  // While set, the create of a URL variable waits until a deployment create arrives, so a deployment that does not wait for the row is created first.
  urlRowWaitsForDeployment: Deferred.Deferred<void> | undefined;
}

function record(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? { ...body } : {};
}

function respond(platform: FakePlatform, method: string, url: URL, body: unknown): Response {
  const path = url.pathname;
  const sent = record(body);

  if (method === 'PUT' && path.startsWith('/upload/')) return new Response(null);

  if (method === 'GET' && path === `/v1/projects/${PROJECT_ID}/branches`) {
    return page([
      {
        id: BRANCH_ID,
        type: 'branch',
        url: `https://api.prisma.test/v1/branches/${BRANCH_ID}`,
        gitName: 'main',
        isDefault: true,
        role: 'production',
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        project: {
          id: PROJECT_ID,
          url: `https://api.prisma.test/v1/projects/${PROJECT_ID}`,
          name: 'shop',
        },
      },
    ]);
  }
  if (method === 'GET' && path === '/v1/services') {
    const logicalId = url.searchParams.get('logicalId');
    return page(
      [...platform.services.values()].filter(
        (service) => logicalId === null || service['logicalId'] === logicalId,
      ),
    );
  }
  if (method === 'POST' && path === '/v1/services') {
    const id = `svc_${platform.services.size + 1}`;
    const service = {
      id,
      type: 'app',
      url: `https://api.prisma.test/v1/services/${id}`,
      name: sent['displayName'],
      region: { id: 'eu-west-3', name: 'Paris' },
      projectId: sent['projectId'],
      branchId: sent['branchId'] ?? BRANCH_ID,
      latestDeploymentId: null,
      appEndpointDomain: `https://${id}.cdg.prisma.build`,
      createdAt: CREATED_AT,
      logicalId: sent['logicalId'] ?? null,
    };
    platform.services.set(id, service);
    return data(service);
  }
  const serviceMatch = path.match(/^\/v1\/services\/([^/]+)(\/[a-z]+)?$/);
  const service = serviceMatch === null ? undefined : platform.services.get(serviceMatch[1] ?? '');
  if (serviceMatch !== null && service !== undefined) {
    const action = serviceMatch[2];
    if (method === 'GET' && action === undefined) return data(service);
    if (method === 'GET' && action === '/deployments') {
      return page(
        [...platform.deployments.values()].filter((d) => d['serviceId'] === service['id']),
      );
    }
    if (method === 'POST' && action === '/deployments') {
      platform.created.push(service['id']);
      platform.events.push(`create:${service['logicalId']}`);
      const id = `dep_${platform.created.length}`;
      const deployment = {
        id,
        type: 'deployment',
        url: `https://api.prisma.test/v1/deployments/${id}`,
        serviceId: service['id'],
        foundryVersionId: `ver_${platform.created.length}`,
        status: 'new',
        previewDomain: null,
        createdAt: CREATED_AT,
      };
      platform.deployments.set(id, deployment);
      return data({ ...deployment, uploadUrl: `https://api.prisma.test/upload/${id}` });
    }
    if (method === 'POST' && action === '/promote') {
      service['latestDeploymentId'] = sent['deploymentId'];
      platform.events.push(`promote:${service['logicalId']}`);
      return data({ appEndpointDomain: service['appEndpointDomain'], reassignedDomains: 0 });
    }
  }
  const deploymentMatch = path.match(/^\/v1\/deployments\/([^/]+)(\/start|\/stop)?$/);
  const deployment =
    deploymentMatch === null ? undefined : platform.deployments.get(deploymentMatch[1] ?? '');
  if (deployment !== undefined) {
    if (method === 'GET' && deploymentMatch?.[2] === undefined) return data(deployment);
    if (method === 'POST' && deploymentMatch?.[2] === '/start') {
      deployment['status'] = 'running';
      deployment['previewDomain'] = `https://${deployment['id']}.preview.prisma.build`;
      return data({ previewDomain: deployment['previewDomain'] });
    }
    if (method === 'POST' && deploymentMatch?.[2] === '/stop') {
      deployment['status'] = 'stopped';
      return data(deployment);
    }
    if (method === 'DELETE') {
      platform.deployments.delete(String(deployment['id']));
      return data(deployment);
    }
  }

  if (method === 'GET' && path === '/v1/environment-variables') {
    const key = url.searchParams.get('key');
    return page([...platform.variables.values()].filter((v) => key === null || v['key'] === key));
  }
  if (method === 'POST' && path === '/v1/environment-variables') {
    const id = `var_${platform.variables.size + 1}`;
    const variable = {
      id,
      type: 'environment-variable',
      url: `https://api.prisma.test/v1/environment-variables/${id}`,
      projectId: sent['projectId'],
      branchId: null,
      class: sent['class'],
      key: sent['key'],
      valueKid: 'kid_1',
      isManagedBySystem: false,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    };
    platform.variables.set(id, variable);
    platform.values.set(String(sent['key']), sent['value']);
    platform.events.push(`variable:${String(sent['key'])}`);
    return data(variable);
  }
  const variable = platform.variables.get(
    path.match(/^\/v1\/environment-variables\/([^/]+)$/)?.[1] ?? '',
  );
  if (variable !== undefined && method === 'GET') return data(variable);
  if (variable !== undefined && method === 'PATCH') {
    platform.values.set(String(variable['key']), sent['value']);
    return data(variable);
  }
  if (variable !== undefined && method === 'DELETE') {
    platform.variables.delete(String(variable['id']));
    platform.values.delete(String(variable['key']));
    return data(variable);
  }

  return Response.json(
    { error: { code: 'unhandled', message: `${method} ${path}` } },
    { status: 400 },
  );
}

function fakePlatform() {
  const platform: FakePlatform = {
    services: new Map(),
    deployments: new Map(),
    created: [],
    variables: new Map(),
    values: new Map(),
    events: [],
    authCreateWaitsForWeb: undefined,
    urlRowWaitsForDeployment: undefined,
  };
  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.gen(function* () {
      const url = new URL(path, 'https://api.prisma.test');
      const creating =
        method === 'POST' ? url.pathname.match(/^\/v1\/services\/([^/]+)\/deployments$/) : null;
      const address = platform.services.get(creating?.[1] ?? '')?.['logicalId'];
      const waitForWeb = platform.authCreateWaitsForWeb;
      if (waitForWeb !== undefined && address === 'shop.web') {
        yield* Deferred.succeed(waitForWeb, undefined);
      }
      if (waitForWeb !== undefined && address === 'shop.auth') {
        yield* Deferred.await(waitForWeb).pipe(Effect.timeoutOption(Duration.millis(500)));
      }
      const waitForDeployment = platform.urlRowWaitsForDeployment;
      const creatingVariable =
        method === 'POST' && url.pathname === '/v1/environment-variables'
          ? record(body)['key']
          : undefined;
      if (waitForDeployment !== undefined && creatingVariable === 'AUTH_URL') {
        yield* Deferred.await(waitForDeployment).pipe(Effect.timeoutOption(Duration.millis(500)));
      }
      const response = respond(platform, method, url, body);
      if (waitForDeployment !== undefined && creating !== null) {
        yield* Deferred.succeed(waitForDeployment, undefined);
      }
      return response;
    }),
  );
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([Prisma.App, Prisma.Deployment, Prisma.EnvironmentVariable]),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Prisma.AppProvider(),
        Prisma.DeploymentProvider(),
        Prisma.EnvironmentVariableProvider(),
        ReleaseProvider(),
      ),
    ),
    Layer.provideMerge(api),
  );
  const createdFor = (address: string) => {
    const service = [...platform.services.values()].find((s) => s['logicalId'] === address);
    return platform.created.filter((serviceId) => serviceId === service?.['id']);
  };
  return {
    platform,
    createdFor,
    stack: scratchStack({ providers, dev: false }, 'compute-redeploy'),
  };
}

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};
const plainAuth = compute({ name: 'auth', deps: {}, build });
const web = compute({
  name: 'web',
  deps: {
    auth: dependency({
      type: 'rpc',
      connection: { params: { url: string() }, hydrate: (v) => v },
    }),
  },
  build,
});

const options = () => ({ workspaceId: 'ws_1', providerParams: new Map() });
const descriptor = computeDescriptor(options);
const graph = {
  root: { id: 'shop' },
  inputBindings: [],
  edges: [{ from: 'shop.auth', to: 'shop.web', input: 'auth', kind: 'dependency' }],
};
const application = {
  projectId: PROJECT_ID,
  branchId: undefined,
  defaultBranchId: BRANCH_ID,
  branchless: false,
};
// The fake platform never unpacks an artifact, so any file serves as one.
const artifact = { path: import.meta.path, sha256: 'sha-artifact' };
const changedArtifact = { path: path.join(import.meta.dir, '..', 'compute.ts'), sha256: 'sha-2' };

const authUrl = urlVariable({ id: 'authUrl', name: 'AUTH_URL', service: 'auth' });
const urlDescriptor = (() => {
  const descriptor = templateVariablesDescriptor(options);
  if (descriptor.kind !== 'resource') throw new Error('url-variable is a resource descriptor');
  return descriptor;
})();

/** `auth` as a template Service whose release command is `release`. */
const releasedAuth = (release: string) =>
  compute({ name: 'auth', deps: {}, build: commandsBuild({ dir: '.', release }) });

function commandsBuild(fields: { dir: string; release: string }): CommandsBuildAdapter {
  return {
    extension: '@prisma/composer-prisma-cloud',
    type: 'commands',
    install: 'true',
    build: 'true',
    start: 'true',
    ...fields,
  };
}

function program(
  authArtifact = artifact,
  webArtifact = artifact,
  publishAuthUrl = false,
  release?: string,
) {
  return Effect.gen(function* () {
    const lowered = new Map<string, Readonly<Record<string, unknown>>>();
    const services = new Map<string, unknown>();
    // One application handle per lowering, as the extension's application hook gives one.
    const handle = { ...application };
    const auth = release === undefined ? plainAuth : releasedAuth(release);
    const loweredGraph = {
      ...graph,
      nodes: [
        ...(publishAuthUrl ? [{ id: 'shop.authUrl', node: authUrl }] : []),
        ...(release !== undefined ? [{ id: 'shop.auth', node: auth }] : []),
      ],
    };
    const ctxOf = (address: string, node: unknown) =>
      ({
        id: address,
        address,
        node,
        graph: loweredGraph,
        application: handle,
        lowered,
        services,
        opts: { configDirectory: os.tmpdir() },
      }) as unknown as LowerContext;
    const authCtx = ctxOf('shop.auth', auth);
    const webCtx = ctxOf('shop.web', web);
    const authProvisioned = yield* descriptor.provision(authCtx);
    const webProvisioned = yield* descriptor.provision(webCtx);
    services.set('shop.auth', authProvisioned);
    services.set('shop.web', webProvisioned);
    const authSerialized = yield* descriptor.serialize(authCtx, authProvisioned, {
      service: { port: 3000 },
      inputs: {},
    });
    const deployed = yield* descriptor.deploy(
      authCtx,
      authProvisioned,
      authArtifact,
      authSerialized,
    );
    lowered.set('shop.auth', deployed.outputs);
    const webSerialized = yield* descriptor.serialize(webCtx, webProvisioned, {
      service: { port: 3000 },
      inputs: { auth: { url: deployed.outputs['url'] } },
    });
    yield* descriptor.deploy(webCtx, webProvisioned, webArtifact, webSerialized);
    // Last, so the deployments above are declared before the URL variable lowers.
    if (publishAuthUrl) yield* urlDescriptor(ctxOf('shop.authUrl', authUrl));
  }) as Effect.Effect<void>;
}

test("an unchanged deploy keeps the deployment of a consumer of the producer's url", async () => {
  const { platform, createdFor, stack } = fakePlatform();

  await runScratch(stack.deploy(program()));
  expect(createdFor('shop.auth')).toHaveLength(1);
  expect(createdFor('shop.web')).toHaveLength(1);
  expect(platform.values.get('COMPOSER_SHOP_WEB_AUTH_URL')).toBe('https://svc_1.cdg.prisma.build');

  await runScratch(stack.deploy(program()));
  expect(createdFor('shop.auth')).toHaveLength(1);
  expect(createdFor('shop.web')).toHaveLength(1);
});

test("a new artifact for the producer replaces its deployment and keeps the consumer's", async () => {
  const { createdFor, stack } = fakePlatform();

  await runScratch(stack.deploy(program()));
  await runScratch(stack.deploy(program(changedArtifact)));

  expect(createdFor('shop.auth')).toHaveLength(2);
  expect(createdFor('shop.web')).toHaveLength(1);
});

test("on a first deploy, the producer is promoted before the consumer's deployment is created", async () => {
  const { platform, stack } = fakePlatform();
  platform.authCreateWaitsForWeb = Deferred.makeUnsafe<void>();

  await runScratch(stack.deploy(program()));

  expect(
    platform.events.filter((event) => event === 'promote:shop.auth' || event === 'create:shop.web'),
  ).toEqual(['promote:shop.auth', 'create:shop.web']);
});

test("when both artifacts change, the producer is promoted before the consumer's new deployment is created", async () => {
  const { platform, createdFor, stack } = fakePlatform();
  await runScratch(stack.deploy(program()));
  platform.events.length = 0;
  platform.authCreateWaitsForWeb = Deferred.makeUnsafe<void>();

  await runScratch(stack.deploy(program(changedArtifact, changedArtifact)));

  expect(createdFor('shop.web')).toHaveLength(2);
  expect(
    platform.events.filter((event) => event === 'promote:shop.auth' || event === 'create:shop.web'),
  ).toEqual(['promote:shop.auth', 'create:shop.web']);
});

test("a template Service's URL row is written before every deployment, and each deployment waits for it", async () => {
  const { platform, stack } = fakePlatform();
  platform.urlRowWaitsForDeployment = Deferred.makeUnsafe<void>();

  await runScratch(stack.deploy(program(artifact, artifact, true)));

  expect(platform.values.get('AUTH_URL')).toBe('https://svc_1.cdg.prisma.build');
  expect(platform.values.get('COMPOSER__OWNS_AUTH_URL')).toBe('shop.auth');
  const order = platform.events.filter(
    (event) => event === 'variable:AUTH_URL' || event.startsWith('create:'),
  );
  expect(order[0]).toBe('variable:AUTH_URL');
  expect(order.slice(1).sort()).toEqual(['create:shop.auth', 'create:shop.web']);
});

test('moving to code, so nothing publishes the URL any more, deletes the URL row and its marker', async () => {
  const { platform, stack } = fakePlatform();
  await runScratch(stack.deploy(program(artifact, artifact, true)));
  expect(platform.values.has('AUTH_URL')).toBe(true);

  await runScratch(stack.deploy(program()));

  expect(platform.values.has('AUTH_URL')).toBe(false);
  expect(platform.values.has('COMPOSER__OWNS_AUTH_URL')).toBe(false);
});

const AUTH_URL = 'https://svc_1.cdg.prisma.build';

test("a template Service's release runs once, in its folder, with every template variable, before any deployment is created", async () => {
  const { platform, createdFor, stack } = fakePlatform();
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'release-')), 'seen');

  await runScratch(
    stack.deploy(program(artifact, artifact, true, `printf '%s\\n' "$AUTH_URL" >> '${out}'`)),
  );

  // Once: Alchemy reconciles a resource again while its props keep changing.
  expect(fs.readFileSync(out, 'utf8')).toBe(`${AUTH_URL}\n`);
  expect(createdFor('shop.auth')).toHaveLength(1);
  expect(platform.events.some((event) => event.startsWith('create:'))).toBe(true);
});

test('a failed release stops the first deploy before any deployment is created', async () => {
  const { platform, stack } = fakePlatform();

  await expect(
    runScratch(stack.deploy(program(artifact, artifact, true, 'echo no schema >&2; exit 3'))),
  ).rejects.toThrow(/release command of the Service "shop.auth" failed[\s\S]*no schema/);

  expect(platform.created).toEqual([]);
});

test('a failed release leaves the running deployments in place', async () => {
  const { createdFor, stack } = fakePlatform();
  await runScratch(stack.deploy(program(artifact, artifact, true, 'true')));

  await expect(
    runScratch(stack.deploy(program(changedArtifact, changedArtifact, true, 'exit 3'))),
  ).rejects.toThrow(/release command/);

  expect(createdFor('shop.auth')).toHaveLength(1);
  expect(createdFor('shop.web')).toHaveLength(1);
});

test('what Alchemy stores for a release holds no template variable', async () => {
  const { stack } = fakePlatform();

  await runScratch(stack.deploy(program(artifact, artifact, true, 'true')));

  const resources = Object.values(stack.stored[stack.name]?.[stack.stage] ?? {});
  const releases = resources
    .map((resource) => JSON.stringify(encodeState(resource)))
    .filter((text) => text.includes('PrismaCloud.Release'));
  expect(releases).toHaveLength(1);
  expect(releases[0]).toContain('"command":"true"');
  expect(releases[0]).not.toContain(AUTH_URL);
  // The variable rows do hold it, which is how the check above would see a leak.
  expect(resources.map((resource) => JSON.stringify(encodeState(resource))).join()).toContain(
    AUTH_URL,
  );
});
