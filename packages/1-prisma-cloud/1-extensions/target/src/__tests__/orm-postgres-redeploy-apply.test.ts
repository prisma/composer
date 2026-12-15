// Two services that read an ORM database, deployed more than once under the real Alchemy apply engine and the real `Prisma.App`, `Prisma.Deployment` and `Prisma.EnvironmentVariable` providers, against a fake Management API. The database, its warm-up and its migration have in-test providers; the migration keeps its real diff.
import { expect, test } from 'bun:test';
import * as path from 'node:path';
import type { LowerContext, LoweredResult } from '@internal/core/deploy';
import * as Prisma from '@internal/prisma-provider';
import {
  data,
  fakeManagementApi,
  page,
  runScratch,
  scratchStack,
} from '@internal/prisma-provider/scratch-stack';
import * as Provider from 'alchemy/Provider';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { compute } from '../compute.ts';
import { computeDescriptor } from '../descriptors/compute.ts';
import { postgresDescriptor } from '../descriptors/orm-postgres.ts';
import { OrmMigration, ormMigrationProviderService } from '../orm-migration-resource.ts';
import { dataContract, postgres } from '../orm-postgres.ts';
import { PgWarm } from '../pg-warm-resource.ts';
import widgetContractJson from './fixtures/widget-contract/emitted/contract.json' with {
  type: 'json',
};

const PROJECT_ID = 'proj_1';
const BRANCH_ID = 'br_default';
const CREATED_AT = '2026-11-30T00:00:00.000Z';
const CONNECTION_STRING = 'postgres://user:pw@db.prisma.test:5432/shop';

interface FakePlatform {
  readonly services: Map<string, Record<string, unknown>>;
  readonly deployments: Map<string, Record<string, unknown>>;
  readonly created: unknown[];
  readonly variables: Map<string, Record<string, unknown>>;
  readonly values: Map<string, unknown>;
  readonly events: string[];
  /** How many deployments had been created when each migration finished. */
  readonly createdWhenMigrated: number[];
  /** While set, the migration waits until a service's deployment is created, so a deployment that does not wait for the migration is created first. */
  migrationWaitsForCreate: Deferred.Deferred<void> | undefined;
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
    createdWhenMigrated: [],
    migrationWaitsForCreate: undefined,
  };
  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.gen(function* () {
      const url = new URL(path, 'https://api.prisma.test');
      const creating =
        method === 'POST' && /^\/v1\/services\/[^/]+\/deployments$/.test(url.pathname);
      const response = respond(platform, method, url, body);
      const waiting = platform.migrationWaitsForCreate;
      if (creating && waiting !== undefined) yield* Deferred.succeed(waiting, undefined);
      return response;
    }),
  );
  const database = Provider.effect(
    Prisma.Database,
    Effect.succeed({
      list: () => Effect.succeed([]),
      reconcile: () => Effect.succeed({ databaseId: 'db_1', databaseName: 'shop.db' } as never),
      delete: () => Effect.void,
    }),
  );
  const connection = Provider.effect(
    Prisma.Connection,
    Effect.succeed({
      list: () => Effect.succeed([]),
      reconcile: () =>
        Effect.succeed({
          connectionId: 'conn_1',
          connectionName: 'shop.db',
          databaseId: 'db_1',
          kind: 'postgres',
          directConnectionString: Redacted.make(CONNECTION_STRING),
        } as never),
      delete: () => Effect.void,
    }),
  );
  const warm = Provider.effect(
    PgWarm,
    Effect.succeed({
      list: () => Effect.succeed([]),
      reconcile: ({ news }) => Effect.succeed({ url: news.url }),
      delete: () => Effect.void,
    }),
  );
  const migration = Provider.effect(
    OrmMigration,
    Effect.succeed({
      ...ormMigrationProviderService(),
      reconcile: () =>
        Effect.gen(function* () {
          const waiting = platform.migrationWaitsForCreate;
          if (waiting !== undefined) {
            yield* Deferred.await(waiting).pipe(Effect.timeoutOption(Duration.seconds(3)));
          }
          platform.createdWhenMigrated.push(platform.created.length);
          platform.events.push('migrate:shop.db');
          return { storageHash: 'hash' };
        }),
    }),
  );
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([
      Prisma.App,
      Prisma.Deployment,
      Prisma.EnvironmentVariable,
      Prisma.Database,
      Prisma.Connection,
    ]),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Prisma.AppProvider(),
        Prisma.DeploymentProvider(),
        Prisma.EnvironmentVariableProvider(),
        database,
        connection,
        warm,
        migration,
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
    stack: scratchStack({ providers, dev: false }, 'orm-postgres-redeploy'),
  };
}

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};
const contract = dataContract(widgetContractJson);
const db = postgres({
  name: 'db',
  contract,
  config: path.join(import.meta.dir, 'fixtures', 'widget-contract', 'source', 'prisma.config.ts'),
  targetRef: '@contract',
});
const web = compute({ name: 'web', deps: { db: postgres(contract) }, build });
const admin = compute({ name: 'admin', deps: { db: postgres(contract) }, build });

const cloud = () => ({ workspaceId: 'ws_1', providerParams: new Map() });
const computeLowering = computeDescriptor(cloud);
const postgresLowering = (() => {
  const descriptor = postgresDescriptor(cloud);
  if (descriptor.kind !== 'resource') throw new Error('postgres must lower as a resource');
  return descriptor;
})();
const graph = {
  root: { id: 'shop' },
  inputBindings: [],
  nodes: [],
  edges: [
    { from: 'shop.db', to: 'shop.web', input: 'db', kind: 'dependency' },
    { from: 'shop.db', to: 'shop.admin', input: 'db', kind: 'dependency' },
  ],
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

function program(webArtifact = artifact) {
  return Effect.gen(function* () {
    const lowered = new Map<string, Readonly<Record<string, unknown>>>();
    const ctxOf = (address: string, node: unknown) =>
      ({ id: address, address, node, graph, application, lowered }) as unknown as LowerContext;
    const database = (yield* postgresLowering(ctxOf('shop.db', db))) as LoweredResult;
    lowered.set('shop.db', database.outputs);
    for (const [address, node, nodeArtifact] of [
      ['shop.web', web, webArtifact],
      ['shop.admin', admin, artifact],
    ] as const) {
      const ctx = ctxOf(address, node);
      const provisioned = yield* computeLowering.provision(ctx);
      const serialized = yield* computeLowering.serialize(ctx, provisioned, {
        service: { port: 3000 },
        inputs: { db: { url: database.outputs['url'] } },
      });
      yield* computeLowering.deploy(ctx, provisioned, nodeArtifact, serialized);
    }
  }) as Effect.Effect<void>;
}

test('an unchanged deploy runs the migration and replaces no deployment of a service that reads the database', async () => {
  const { platform, createdFor, stack } = fakePlatform();

  await runScratch(stack.deploy(program()));
  expect(createdFor('shop.web')).toHaveLength(1);
  expect(createdFor('shop.admin')).toHaveLength(1);
  expect(platform.values.get('COMPOSER_SHOP_WEB_DB_URL')).toBe(CONNECTION_STRING);
  platform.events.length = 0;

  await runScratch(stack.deploy(program()));

  expect(platform.events).toEqual(['migrate:shop.db']);
  expect(createdFor('shop.web')).toHaveLength(1);
  expect(createdFor('shop.admin')).toHaveLength(1);
});

test("on a first deploy, each service's deployment is created only after the migration", async () => {
  const { platform, stack } = fakePlatform();
  platform.migrationWaitsForCreate = Deferred.makeUnsafe<void>();

  await runScratch(stack.deploy(program()));

  expect(platform.createdWhenMigrated).toEqual([0]);
  expect(platform.events[0]).toBe('migrate:shop.db');
  expect(platform.events.filter((event) => event.startsWith('create:')).sort()).toEqual([
    'create:shop.admin',
    'create:shop.web',
  ]);
});

test("a new artifact for one service replaces only that service's deployment, after the migration", async () => {
  const { platform, createdFor, stack } = fakePlatform();
  await runScratch(stack.deploy(program()));
  platform.events.length = 0;
  platform.migrationWaitsForCreate = Deferred.makeUnsafe<void>();

  await runScratch(stack.deploy(program(changedArtifact)));

  expect(createdFor('shop.web')).toHaveLength(2);
  expect(createdFor('shop.admin')).toHaveLength(1);
  expect(platform.createdWhenMigrated).toEqual([0, 2]);
  expect(platform.events).toEqual(['migrate:shop.db', 'create:shop.web']);
});
