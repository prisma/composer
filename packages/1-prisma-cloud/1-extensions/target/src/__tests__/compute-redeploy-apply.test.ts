// Two services, deployed under the real Alchemy apply engine and the real `Prisma.App`, `Prisma.Deployment` and `Prisma.EnvironmentVariable` providers, against a fake Management API that stores each service's variables.
import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { appRoot, dependency, Load, string } from '@internal/core';
import type { LowerContext, LoweredResult } from '@internal/core/deploy';
import { secretString } from '@internal/foundation/arktype';
import { appAfter, type ManagementApiClient } from '@internal/lowering';
import { migrateRowsOnRead } from '@internal/lowering/state';
import * as Prisma from '@internal/prisma-provider';
import {
  data,
  fakeManagementApi,
  page,
  runScratch,
  scratchStack,
} from '@internal/prisma-provider/testing';
import * as Output from 'alchemy/Output';
import * as Provider from 'alchemy/Provider';
import { State } from 'alchemy/State';
import { type } from 'arktype';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { compute } from '../compute.ts';
import { PrismaCloudContainer } from '../container.ts';
import { serializeDeployPreflightPayload } from '../control/preflight-payload.ts';
import { computeDescriptor } from '../descriptors/compute.ts';
import { rawPostgresDescriptor } from '../descriptors/raw-postgres.ts';
import { legacyNodeResourceId } from '../legacy-resource-ids.ts';
import { MigrateCommand } from '../migrate-command-resource.ts';
import { PgWarm } from '../pg-warm-resource.ts';
import { variable } from '../platform-variable.ts';
import { runPreflight } from '../preflight.ts';
import { rawPostgresNode } from '../raw-postgres.ts';
import { resourceId } from '../resource-ids.ts';
import {
  declareServiceVariableNames,
  ServiceVariableNamesProvider,
} from '../service-variable-names.ts';
import { resourceVariables, templateVariables } from '../template-variables.ts';
import { urlVariable } from '../url-variable.ts';
import { connectionStringOf, fakeServiceConnections } from './fake-service-connections.ts';
import { secretVariable } from './variable-values.ts';

const PROJECT_ID = 'proj_1';
const BRANCH_ID = 'br_default';
const CREATED_AT = '2026-11-20T00:00:00.000Z';

type ServiceVariables = Record<string, string | null>;

interface FakePlatform {
  readonly services: Map<string, Record<string, unknown>>;
  readonly deployments: Map<string, Record<string, unknown>>;
  // A deleted deployment stays listed.
  readonly created: { readonly serviceId: unknown; readonly variables: ServiceVariables }[];
  /** What is stored on each service, by service ID. */
  readonly stored: Map<string, Map<string, string>>;
  readonly connections: ReturnType<typeof fakeServiceConnections>;
  /** What is stored on the branch or in a group. */
  readonly variables: Map<string, Record<string, unknown>>;
  readonly requests: string[];
  readonly events: string[];
  // While set, the producer's deployment create waits until the consumer's arrives, so a consumer that does not wait for its producer is created first.
  authCreateWaitsForWeb: Deferred.Deferred<void> | undefined;
  /** The address of the service whose deployments fail to start. */
  failStartOf: string | undefined;
  /** Deployments that keep a connection open, so a stop never finishes. */
  readonly neverStop: Set<string>;
  failMigration: boolean;
  /** The branch variable whose deletion the platform refuses. */
  refuseDeleteOf: string | undefined;
  refuseServiceDelete: boolean;
}

function record(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? { ...body } : {};
}

const refused = (message: string) =>
  Response.json({ error: { code: 'refused', message } }, { status: 400 });

function respond(platform: FakePlatform, method: string, url: URL, body: unknown): Response {
  const path = url.pathname;
  const sent = record(body);

  if (method === 'PUT' && path.startsWith('/upload/')) return new Response(null);
  const connectionResponse = platform.connections.respond(method, url, sent);
  if (connectionResponse !== undefined) return connectionResponse;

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
    if (method === 'PATCH' && action === undefined) {
      if ('displayName' in sent) service['name'] = sent['displayName'];
      if ('branchId' in sent) service['branchId'] = sent['branchId'];
      if ('logicalId' in sent) service['logicalId'] = sent['logicalId'];
      return data(service);
    }
    if (method === 'DELETE' && action === undefined) {
      if (platform.refuseServiceDelete) return refused('service delete refused');
      platform.services.delete(String(service['id']));
      return new Response(null, { status: 204 });
    }
    const stored = platform.stored.get(String(service['id'])) ?? new Map<string, string>();
    if (method === 'GET' && action === '/variables') {
      const received = (key: string, source: object) => ({
        key,
        isManagedBySystem: false,
        updatedAt: CREATED_AT,
        source,
      });
      return page([
        ...[...stored.keys()].map((key) =>
          received(key, { type: 'service', serviceId: service['id'] }),
        ),
        ...[...platform.variables.values()]
          .filter(({ key }) => !stored.has(String(key)))
          .map(({ key }) => received(String(key), { type: 'override' })),
      ]);
    }
    if (method === 'GET' && action === '/deployments') {
      return page(
        [...platform.deployments.values()].filter((d) => d['serviceId'] === service['id']),
      );
    }
    if (method === 'POST' && action === '/deployments') {
      const variables = record(sent['variables']) as ServiceVariables;
      const taken = platform.connections.takeVariables(
        String(service['id']),
        Object.keys(variables),
        sent['replaceConnectionIds'],
      );
      if (taken !== undefined) return taken;
      platform.created.push({ serviceId: service['id'], variables });
      for (const [key, value] of Object.entries(variables)) {
        if (value === null) stored.delete(key);
        else stored.set(key, value);
      }
      platform.stored.set(String(service['id']), stored);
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
        environment: Object.fromEntries(stored),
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
    const address = platform.services.get(String(deployment['serviceId']))?.['logicalId'];
    if (method === 'POST' && deploymentMatch?.[2] === '/start') {
      if (address === platform.failStartOf) return refused('start refused');
      deployment['status'] = 'running';
      deployment['previewDomain'] = `https://${deployment['id']}.preview.prisma.build`;
      return data({ previewDomain: deployment['previewDomain'] });
    }
    if (method === 'POST' && deploymentMatch?.[2] === '/stop') {
      const stuck = platform.neverStop.has(String(deployment['id']));
      deployment['status'] = stuck ? 'stopping' : 'stopped';
      return data(deployment);
    }
    if (method === 'DELETE') {
      platform.deployments.delete(String(deployment['id']));
      platform.events.push(`delete:${address}`);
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
      branchId: sent['branchId'] ?? null,
      class: sent['class'],
      key: sent['key'],
      valueKid: 'kid_1',
      isManagedBySystem: false,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    };
    platform.variables.set(id, variable);
    return data(variable);
  }
  const variable = platform.variables.get(
    path.match(/^\/v1\/environment-variables\/([^/]+)$/)?.[1] ?? '',
  );
  if (variable !== undefined && method === 'GET') return data(variable);
  if (variable !== undefined && method === 'PATCH') return data(variable);
  if (variable !== undefined && method === 'DELETE') {
    if (variable['key'] === platform.refuseDeleteOf) return refused('delete refused');
    platform.variables.delete(String(variable['id']));
    platform.events.push(`delete-variable:${String(variable['key'])}`);
    return data(variable);
  }

  return Response.json(
    { error: { code: 'unhandled', message: `${method} ${path}` } },
    { status: 400 },
  );
}

/** Time that passes as soon as something sleeps, so a wait for a deployment to stop times out at once. */
const impatientClock = (): Clock.Clock => {
  let now = Date.now();
  const nanos = () => BigInt(now) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    sleep: (duration) =>
      Effect.andThen(
        Effect.sync(() => {
          now += Duration.toMillis(duration);
        }),
        Effect.yieldNow,
      ),
  } as Clock.Clock;
};

function fakePlatform() {
  const stored: FakePlatform['stored'] = new Map();
  const events: string[] = [];
  const platform: FakePlatform = {
    services: new Map(),
    deployments: new Map(),
    created: [],
    stored,
    connections: fakeServiceConnections(stored, events),
    variables: new Map(),
    requests: [],
    events,
    authCreateWaitsForWeb: undefined,
    failStartOf: undefined,
    neverStop: new Set(),
    failMigration: false,
    refuseDeleteOf: undefined,
    refuseServiceDelete: false,
  };
  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.gen(function* () {
      const url = new URL(path, 'https://api.prisma.test');
      platform.requests.push(`${method} ${url.pathname}`);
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
      return respond(platform, method, url, body);
    }),
  );
  const timestamps = { createdAt: CREATED_AT };
  const databaseProviders = Layer.mergeAll(
    Provider.effect(
      Prisma.Database,
      Effect.succeed({
        list: () => Effect.succeed([]),
        reconcile: ({ id }: { id: string }) =>
          Effect.succeed({ databaseId: id, databaseName: id, ...timestamps } as never),
        delete: ({ output }) =>
          Effect.suspend(() => {
            const connected = [...platform.connections.connections.values()].some(
              ({ database }) => database.id === output.databaseId,
            );
            if (connected) return Effect.die(new Error('a Service is connected to the database'));
            events.push(`delete-database:${output.databaseId}`);
            return Effect.void;
          }),
      }),
    ),
    Provider.effect(
      Prisma.Connection,
      Effect.succeed({
        list: () => Effect.succeed([]),
        reconcile: ({ id }: { id: string }) =>
          Effect.succeed({
            connectionId: id,
            directConnectionString: Redacted.make('postgres://direct'),
            pooledConnectionString: Redacted.make('postgres://pooled'),
          } as never),
        delete: () => Effect.void,
      }),
    ),
    Provider.effect(
      PgWarm,
      Effect.succeed({
        list: () => Effect.succeed([]),
        reconcile: ({ news }) => Effect.succeed({ url: news.url }),
        delete: () => Effect.void,
      }),
    ),
    Provider.effect(
      MigrateCommand,
      Effect.succeed({
        list: () => Effect.succeed([]),
        diff: () => Effect.succeed({ action: 'update' as const }),
        reconcile: () =>
          Effect.gen(function* () {
            // Long enough for a deployment that does not wait to be created first.
            yield* Effect.sleep(Duration.millis(50));
            if (platform.failMigration) return yield* Effect.die(new Error('migration failed'));
            platform.events.push('migrated');
            return {};
          }),
        delete: () => Effect.void,
      }),
    ),
  );
  const collection = [
    Prisma.App,
    Prisma.Deployment,
    Prisma.EnvironmentVariable,
    Prisma.Database,
    Prisma.Connection,
  ];
  const providersOf047 = Layer.effect(Prisma.Providers, Provider.collection(collection)).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Prisma.AppProvider(),
        Prisma.DeploymentProvider(),
        Prisma.EnvironmentVariableProvider(),
        ServiceVariableNamesProvider(),
        databaseProviders,
      ),
    ),
    Layer.provideMerge(api),
  );
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([...collection, Prisma.ServiceConnection]),
  ).pipe(
    Layer.provideMerge(Prisma.ServiceConnectionProvider()),
    Layer.provideMerge(providersOf047),
  );
  const stack = scratchStack(
    { providers, dev: false, wrapState: migrateRowsOnRead },
    'compute-redeploy',
  );
  const stackOf047 = scratchStack(
    {
      providers: providersOf047,
      dev: false,
      wrapState: () => Effect.flatten(State).pipe(Effect.provide(stack.state)),
    },
    'compute-redeploy',
  );
  const failureOf = async (deploying: ReturnType<typeof stack.deploy<void, never>>) => {
    const exit = await runScratch(Effect.exit(deploying));
    if (Exit.isSuccess(exit)) throw new Error('expected the deploy to fail');
    return Cause.pretty(exit.cause);
  };
  const serviceIdOf = (address: string) =>
    [...platform.services.values()].find((s) => s['logicalId'] === address)?.['id'];
  /** The variables of each deployment created for the service, in order. */
  const sentTo = (address: string) =>
    platform.created
      .filter(({ serviceId }) => serviceId === serviceIdOf(address))
      .map(({ variables }) => variables);
  return {
    platform,
    /** Creates a Service as the platform does before a first deploy: it has a logicalId and no deployment. */
    createService: (service: {
      readonly logicalId: string;
      readonly displayName?: string;
      readonly branchId?: string;
    }) => {
      const created = respond(platform, 'POST', new URL('https://api.prisma.test/v1/services'), {
        projectId: PROJECT_ID,
        displayName: service.logicalId,
        ...service,
      });
      return created.json().then((body) => String(record(record(body)['data'])['id']));
    },
    /** The requests that change something, in order. An unchanged deploy promotes each deployment again, so those are left out. */
    writes: () =>
      platform.requests.filter(
        (request) => !request.startsWith('GET ') && !request.endsWith('/promote'),
      ),
    sentTo,
    storedOn: (address: string) =>
      Object.fromEntries(platform.stored.get(String(serviceIdOf(address))) ?? []),
    variableKeys: () => [...platform.variables.values()].map(({ key }) => String(key)).sort(),
    variableWrites: () =>
      platform.requests.filter((request) => /^(POST|PATCH) .*environment-variables/.test(request)),
    stack,
    deploy: (effect: Effect.Effect<void>) => runScratch(stack.deploy(effect)),
    /** Runs a deploy that must fail, and returns the failure's text. */
    failToDeploy: (effect: Effect.Effect<void>) => failureOf(stack.deploy(effect)),
    /** The same with the resources 0.47.0 knew, on the same deploy state. */
    failToDeployWith047: (effect: Effect.Effect<void>) => failureOf(stackOf047.deploy(effect)),
    destroy: () => runScratch(stack.destroy()),
    savedNames: (address: string) =>
      stack.stored[stack.name]?.[stack.stage]?.[resourceId(address, 'service-variable-names')]
        ?.attr?.['names'],
  };
}

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};
const urlDependency = () =>
  dependency({
    type: 'rpc',
    connection: { params: { url: string() }, hydrate: (v) => v },
  });
const auth = compute({ name: 'auth', deps: {}, build });
const webReading = (inputs: readonly string[]) =>
  compute({
    name: 'web',
    deps: Object.fromEntries(inputs.map((input) => [input, urlDependency()])),
    build,
  });

const webReadingStripeKey = compute({
  name: 'web',
  deps: { auth: urlDependency() },
  input: type({ stripeKey: secretString() }),
  build,
});

// The fake platform never unpacks an artifact, so any file serves as one.
const artifact = { path: import.meta.path, sha256: 'sha-artifact' };
const changedArtifact = {
  path: path.join(import.meta.dir, '..', 'compute.ts'),
  sha256: 'sha-2',
};

const authUrl = {
  id: 'shop.authUrl',
  node: urlVariable({ service: 'auth' }),
};
const database = [
  { id: 'shop.database', node: rawPostgresNode('database', { migrate: 'migrate', dir: '.' }) },
  {
    id: 'shop.databaseVariables',
    node: resourceVariables({
      id: 'databaseVariables',
      resource: 'database',
      variables: { DATABASE_URL: 'url', DATABASE_URL_POOLED: 'pooledUrl' },
    }),
  },
];

interface Shape {
  /** The template app's entries besides its services. Empty for an app written in code. */
  readonly template?: readonly { readonly id: string; readonly node: unknown }[];
  /** Services outside this app that web reads a url from. */
  readonly reads?: readonly string[];
  readonly authPort?: number;
  readonly authArtifact?: typeof artifact;
  readonly webArtifact?: typeof artifact;
  /** The branch of a preview environment. Production when absent. */
  readonly branchId?: string | undefined;
  /** The state was written before 0.35.0, when resource IDs and variable names left out the app name. */
  readonly legacyIds?: boolean;
  /** What the deploy check handed the lowering. When set, web reads STRIPE_SECRET_KEY. */
  readonly preflight?: string | undefined;
  /** The region the deploy puts its Services in. The Project's own when absent. */
  readonly region?: 'us-east-1';
}

const applicationOf = ({ branchId }: Shape) => ({
  projectId: PROJECT_ID,
  branchId,
  defaultBranchId: branchId === undefined ? BRANCH_ID : undefined,
  branchless: false,
});

const graphOf = ({ template = [], preflight }: Shape) => ({
  root: { id: 'shop' },
  inputBindings:
    preflight === undefined
      ? []
      : [
          {
            serviceAddress: 'shop.web',
            binding: { stripeKey: secretVariable('STRIPE_SECRET_KEY') },
          },
        ],
  nodes: template,
  // A template Service declares no dependencies.
  edges:
    template.length > 0
      ? []
      : [{ from: 'shop.auth', to: 'shop.web', input: 'auth', kind: 'dependency' }],
});

function program(shape: Shape = {}) {
  const { template = [], reads = [], authPort = 3000 } = shape;
  const isTemplate = template.length > 0;
  const descriptor = computeDescriptor(() => ({
    workspaceId: 'ws_1',
    providerParams: new Map(),
    ...(shape.region === undefined ? {} : { region: shape.region }),
  }));
  return Effect.gen(function* () {
    const lowered = new Map<string, Readonly<Record<string, unknown>>>();
    const services = new Map<string, unknown>();
    // One application handle per lowering, as the extension's application hook gives one.
    const application = applicationOf(shape);
    const graph = graphOf(shape);
    const ctxOf = (address: string, node: unknown) =>
      ({
        id: address,
        address,
        node,
        graph,
        application,
        lowered,
        services,
        preflight: shape.preflight,
        opts: { configDirectory: import.meta.dir },
      }) as unknown as LowerContext;
    const web =
      shape.preflight === undefined
        ? webReading(isTemplate ? reads : ['auth', ...reads])
        : webReadingStripeKey;
    const authCtx = ctxOf('shop.auth', auth);
    const webCtx = ctxOf('shop.web', web);
    const authProvisioned = yield* descriptor.provision(authCtx);
    const webProvisioned = yield* descriptor.provision(webCtx);
    services.set('shop.auth', authProvisioned);
    services.set('shop.web', webProvisioned);
    const authSerialized = yield* descriptor.serialize(authCtx, authProvisioned, {
      service: { port: authPort },
      inputs: {},
    });
    const deployed = yield* descriptor.deploy(
      authCtx,
      authProvisioned,
      shape.authArtifact ?? artifact,
      authSerialized,
    );
    lowered.set('shop.auth', deployed.outputs);
    const webSerialized = yield* descriptor.serialize(webCtx, webProvisioned, {
      service: { port: 3000 },
      inputs: {
        ...(isTemplate ? {} : { auth: { url: deployed.outputs['url'] } }),
        ...Object.fromEntries(reads.map((name) => [name, { url: `https://${name}.example` }])),
      },
    });
    yield* descriptor.deploy(webCtx, webProvisioned, shape.webArtifact ?? artifact, webSerialized);
  }) as Effect.Effect<void>;
}

const AUTH_URL = 'https://svc_1.cdg.prisma.build';
const authVariables = { COMPOSER_SHOP_AUTH_PORT: '3000' };
const webVariables = { COMPOSER_SHOP_WEB_AUTH_URL: AUTH_URL, COMPOSER_SHOP_WEB_PORT: '3000' };
const templateUrl = { AUTH_URL };
const templateDatabase = {
  DATABASE_URL: connectionStringOf('shop.database', 'direct'),
  DATABASE_URL_POOLED: connectionStringOf('shop.database', 'pooled'),
};

test('each deployment is created with the variables its service reads, and nothing is stored on the branch or in a group', async () => {
  for (const branchId of [undefined, 'br_preview']) {
    const { deploy, sentTo, variableWrites } = fakePlatform();

    await deploy(program({ branchId, reads: ['billing'] }));
    expect(sentTo('shop.auth')).toEqual([authVariables]);
    expect(sentTo('shop.web')).toEqual([
      { ...webVariables, COMPOSER_SHOP_WEB_BILLING_URL: 'https://billing.example' },
    ]);

    await deploy(program({ branchId, authPort: 4000 }));
    await deploy(program({ branchId, template: [authUrl, ...database] }));
    await deploy(program({ branchId, template: [authUrl] }));

    expect(variableWrites()).toEqual([]);
  }
});

test("an unchanged deploy keeps the deployment of a consumer of the producer's url", async () => {
  const { deploy, sentTo } = fakePlatform();

  await deploy(program());
  await deploy(program());

  expect(sentTo('shop.auth')).toHaveLength(1);
  expect(sentTo('shop.web')).toHaveLength(1);
});

test("a new artifact for the producer replaces its deployment and keeps the consumer's", async () => {
  const { deploy, sentTo } = fakePlatform();

  await deploy(program());
  await deploy(program({ authArtifact: changedArtifact }));

  expect(sentTo('shop.auth')).toHaveLength(2);
  expect(sentTo('shop.web')).toHaveLength(1);
});

test('a changed value replaces only the service that receives it', async () => {
  const { deploy, sentTo } = fakePlatform();

  await deploy(program());
  await deploy(program({ authPort: 4000 }));

  expect(sentTo('shop.auth')).toEqual([authVariables, { COMPOSER_SHOP_AUTH_PORT: '4000' }]);
  expect(sentTo('shop.web')).toHaveLength(1);
});

test('a changed value in the custom group the branch receives replaces only the service that reads it', async () => {
  const { deploy, sentTo } = fakePlatform();
  const graph = Load(
    appRoot('shop', ({ provision }) => {
      const stripeKey = provision(variable.secret({ name: 'STRIPE_SECRET_KEY' }));
      provision(
        compute({ name: 'web', deps: {}, input: type({ stripeKey: secretString() }), build }),
        { input: { stripeKey } },
      );
    }),
  );
  const deployWithValueFrom = async (updatedAt: string) => {
    const client = {
      GET: async () => ({
        data: {
          data: [
            {
              key: 'STRIPE_SECRET_KEY',
              updatedAt,
              isManagedBySystem: false,
              source: { type: 'group', group: 'staging' },
            },
          ],
          pagination: { nextCursor: null, hasMore: false },
        },
        response: new Response(null, { status: 200 }),
      }),
    } as unknown as ManagementApiClient;
    const checked = await runPreflight(
      {
        graph,
        configuration: {},
        secrets: {},
        container: new PrismaCloudContainer(
          { appName: 'shop', environment: 'staging' },
          PROJECT_ID,
          'br_staging',
        ),
        environment: 'staging',
      },
      { client },
    );
    await deploy(
      program({ branchId: 'br_staging', preflight: serializeDeployPreflightPayload(checked) }),
    );
  };

  await deployWithValueFrom('2026-12-01T00:00:00.000Z');
  await deployWithValueFrom('2026-12-01T00:00:00.000Z');
  expect(sentTo('shop.web')).toHaveLength(1);

  await deployWithValueFrom('2026-12-02T00:00:00.000Z');
  expect(sentTo('shop.web')).toHaveLength(2);
  expect(sentTo('shop.auth')).toHaveLength(1);
});

test('a dropped dependency replaces the service once and removes its variables, and the next unchanged deploy replaces nothing', async () => {
  const { deploy, sentTo, storedOn } = fakePlatform();

  await deploy(program({ reads: ['billing'] }));
  await deploy(program());
  await deploy(program());

  expect(sentTo('shop.web').slice(1)).toEqual([
    { ...webVariables, COMPOSER_SHOP_WEB_BILLING_URL: null },
  ]);
  expect(storedOn('shop.web')).toEqual(webVariables);
  expect(sentTo('shop.auth')).toHaveLength(1);
});

test("a dropped dependency's variables are removed when the deployment that carried them failed to start", async () => {
  const { platform, deploy, failToDeploy, storedOn } = fakePlatform();
  await deploy(program());
  platform.failStartOf = 'shop.web';
  expect(await failToDeploy(program({ reads: ['billing'] }))).toContain('start refused');
  expect(storedOn('shop.web')).toHaveProperty('COMPOSER_SHOP_WEB_BILLING_URL');
  platform.failStartOf = undefined;

  await deploy(program());

  expect(storedOn('shop.web')).toEqual(webVariables);
});

test('a service that a failed destroy left behind loses its old keys on the next deploy', async () => {
  const { platform, stack, deploy, storedOn, savedNames } = fakePlatform();
  await deploy(program({ reads: ['billing'] }));
  platform.refuseServiceDelete = true;

  const exit = await runScratch(Effect.exit(stack.destroy()));

  expect(Exit.isFailure(exit)).toBe(true);
  expect(savedNames('shop.web')).toBeUndefined();
  expect(storedOn('shop.web')).toHaveProperty('COMPOSER_SHOP_WEB_BILLING_URL');

  platform.refuseServiceDelete = false;
  await deploy(program());

  expect(platform.services.size).toBe(2);
  expect(storedOn('shop.web')).toEqual(webVariables);
});

test("on a first deploy, the producer is promoted before the consumer's deployment is created", async () => {
  const { platform, deploy } = fakePlatform();
  platform.authCreateWaitsForWeb = Deferred.makeUnsafe<void>();

  await deploy(program());

  expect(
    platform.events.filter((event) => event === 'promote:shop.auth' || event === 'create:shop.web'),
  ).toEqual(['promote:shop.auth', 'create:shop.web']);
});

test("when both artifacts change, the producer is promoted before the consumer's new deployment is created", async () => {
  const { platform, deploy, sentTo } = fakePlatform();
  await deploy(program());
  platform.events.length = 0;
  platform.authCreateWaitsForWeb = Deferred.makeUnsafe<void>();

  await deploy(program({ authArtifact: changedArtifact, webArtifact: changedArtifact }));

  expect(sentTo('shop.web')).toHaveLength(2);
  expect(
    platform.events.filter((event) => event === 'promote:shop.auth' || event === 'create:shop.web'),
  ).toEqual(['promote:shop.auth', 'create:shop.web']);
});

test('a service with more than 50 variables is refused, with its count and the limit, before any request', async () => {
  const { platform, failToDeploy } = fakePlatform();
  const services = (count: number) => Array.from({ length: count }, (_, i) => `service${i}`);

  const message = await failToDeploy(program({ reads: services(49) }));

  expect(message).toContain(
    'The service "shop.web" needs 51 variables, but Prisma Cloud stores at most 50 on one service. If you are adding entries or dependencies, leave some of them out. Do not make room with a database or bucket that is already deployed: removing it from this app, or moving it to another app, deletes it and its data.',
  );
  expect(platform.requests).toEqual([]);

  const atLimit = fakePlatform();
  await atLimit.deploy(program({ reads: services(48) }));
  expect(Object.keys(atLimit.storedOn('shop.web'))).toHaveLength(50);
});

test('the list of variable names of every service is in deploy state', async () => {
  const { deploy, savedNames } = fakePlatform();

  await deploy(program());
  expect(savedNames('shop.auth')).toEqual(Object.keys(authVariables));
  expect(savedNames('shop.web')).toEqual(Object.keys(webVariables));

  await deploy(program({ template: [authUrl] }));
  expect(savedNames('shop.auth')).toEqual(['AUTH_URL', ...Object.keys(authVariables)]);
});

describe('a template app', () => {
  const template = [authUrl, ...database];

  test('every Service receives every template variable, with no marker', async () => {
    const { deploy, sentTo, storedOn } = fakePlatform();

    await deploy(program({ template }));
    await deploy(program({ template }));

    expect(sentTo('shop.auth')).toEqual([{ ...authVariables, ...templateUrl }]);
    expect(sentTo('shop.web')).toEqual([{ COMPOSER_SHOP_WEB_PORT: '3000', ...templateUrl }]);
    expect(storedOn('shop.auth')).toEqual({
      ...authVariables,
      ...templateUrl,
      ...templateDatabase,
    });
    expect(storedOn('shop.web')).toEqual({
      COMPOSER_SHOP_WEB_PORT: '3000',
      ...templateUrl,
      ...templateDatabase,
    });
  });

  test("an entry's variables are removed from every Service when the entry goes, once", async () => {
    const { deploy, sentTo, storedOn } = fakePlatform();
    await deploy(program({ template }));

    await deploy(program({ template: [authUrl] }));
    await deploy(program({ template: [authUrl] }));

    const removed = { DATABASE_URL: null, DATABASE_URL_POOLED: null };
    expect(sentTo('shop.auth').slice(1)).toEqual([
      { ...authVariables, ...templateUrl, ...removed },
    ]);
    expect(sentTo('shop.web')).toHaveLength(2);
    expect(storedOn('shop.web')).toEqual({ COMPOSER_SHOP_WEB_PORT: '3000', ...templateUrl });
  });

  test('a variable of the same name on the branch is neither changed nor removed', async () => {
    const { platform, deploy, sentTo, variableKeys } = fakePlatform();
    platform.variables.set('var_user', { id: 'var_user', key: 'DATABASE_URL' });

    await deploy(program({ template }));
    await deploy(program({ template: [authUrl] }));
    await deploy(program({ template: [authUrl], authArtifact: changedArtifact }));

    expect(variableKeys()).toEqual(['DATABASE_URL']);
    expect(sentTo('shop.auth').at(-1)).toEqual({ ...authVariables, ...templateUrl });
  });

  test("each Service's deployment waits for the database's migration, and none is created when it fails", async () => {
    const { platform, deploy, failToDeploy, sentTo } = fakePlatform();

    await deploy(program({ template }));
    const creates = platform.events.filter((event) => /^(migrated|create:)/.test(event));
    expect(creates[0]).toBe('migrated');
    expect(creates.slice(1).sort()).toEqual(['create:shop.auth', 'create:shop.web']);

    platform.failMigration = true;
    await failToDeploy(
      program({ template, authArtifact: changedArtifact, webArtifact: changedArtifact }),
    );
    expect(sentTo('shop.auth')).toHaveLength(1);
    expect(sentTo('shop.web')).toHaveLength(1);
  });
});

describe('the upgrade from 0.44.0 or earlier, which stored every variable on the branch or in the production group', () => {
  const codeValues = { 'shop.auth': authVariables, 'shop.web': webVariables };
  const legacyCodeValues = {
    'shop.auth': { COMPOSER_AUTH_PORT: '3000' },
    'shop.web': { COMPOSER_WEB_AUTH_URL: AUTH_URL, COMPOSER_WEB_PORT: '3000' },
  };
  const templateValues = {
    'shop.auth': authVariables,
    'shop.web': { COMPOSER_SHOP_WEB_PORT: '3000' },
  };

  /** What 0.44.0 declared: a stored variable per key, a marker per template variable, and deployments that wait for them and repeat their values as triggers. */
  function previousReleaseProgram(shape: Shape) {
    const { legacyIds = false } = shape;
    return Effect.gen(function* () {
      const graph = graphOf(shape);
      const isTemplate = graph.nodes.length > 0;
      const classAndBranch =
        shape.branchId === undefined
          ? { class: 'production' as const }
          : { class: 'preview' as const, branchId: shape.branchId };
      const store = (id: string, key: string, value: string | Output.Output<string>) =>
        Prisma.EnvironmentVariable(legacyIds ? `${key}-var` : resourceId(id, 'env', key), {
          project: PROJECT_ID,
          key,
          value: Output.isOutput(value) ? Output.map(value, Redacted.make) : Redacted.make(value),
          ...classAndBranch,
        });
      const shared = [];
      for (const { address, name, source } of templateVariables(graph as never)) {
        const markerKey = `COMPOSER__OWNS_${name}`;
        const marker = yield* store(address, markerKey, source);
        const value = Output.map(marker.environmentVariableId, () => `value of ${name}`);
        shared.push({ key: name, value, stored: yield* store(address, name, value) });
      }
      const values: Record<string, Record<string, string>> = isTemplate
        ? templateValues
        : legacyIds
          ? legacyCodeValues
          : codeValues;
      for (const [address, ownValues] of Object.entries(values)) {
        const { appId } = yield* Prisma.App(
          legacyIds ? legacyNodeResourceId('shop', address, 'svc') : resourceId(address),
          {
            project: PROJECT_ID,
            displayName: address,
            logicalId: address,
            ...(shape.branchId === undefined ? {} : { branchId: shape.branchId }),
          },
        );
        const own = [];
        for (const [key, value] of Object.entries(ownValues)) {
          own.push({ key, value, stored: yield* store(address, key, value) });
        }
        const variables = [...own, ...shared];
        const deploymentId = legacyIds
          ? legacyNodeResourceId('shop', address, 'deploy')
          : resourceId(address, 'deployment');
        yield* Prisma.Deployment(deploymentId, {
          app: Output.flatMap(
            Output.all(appId, ...variables.map(({ stored }) => Output.of(stored))),
            () => appId,
          ),
          artifactPath: artifact.path,
          artifactContentType: 'application/gzip',
          triggers: Object.fromEntries(variables.map(({ key, value }) => [key, value])),
          portMapping: { http: 3000 },
          start: true,
          promote: true,
        });
      }
    }) as Effect.Effect<void>;
  }

  const codeKeys = [...Object.keys(authVariables), ...Object.keys(webVariables)].sort();
  const templateKeys = [
    'AUTH_URL',
    'COMPOSER_SHOP_AUTH_PORT',
    'COMPOSER_SHOP_WEB_PORT',
    'COMPOSER__OWNS_AUTH_URL',
  ];
  const shapes: {
    name: string;
    shape: Shape;
    keys: string[];
    auth: ServiceVariables;
    web: ServiceVariables;
  }[] = [undefined, 'br_preview'].flatMap((branchId) => {
    const where = branchId === undefined ? 'production' : 'a preview';
    return [
      {
        name: `an app written in code, on ${where}`,
        shape: { branchId },
        keys: codeKeys,
        auth: authVariables,
        web: webVariables,
      },
      {
        name: `a template app, on ${where}`,
        shape: { branchId, template: [authUrl] },
        keys: templateKeys,
        auth: { ...authVariables, ...templateUrl },
        web: { COMPOSER_SHOP_WEB_PORT: '3000', ...templateUrl },
      },
      {
        name: `an app written in code with resource IDs from before 0.35.0, on ${where}`,
        shape: { branchId, legacyIds: true },
        keys: ['COMPOSER_AUTH_PORT', 'COMPOSER_WEB_AUTH_URL', 'COMPOSER_WEB_PORT'],
        auth: authVariables,
        web: webVariables,
      },
    ];
  });

  test.each(shapes)(
    'replaces each deployment once, with every value, then deletes the old variables: $name',
    async ({ shape, keys, auth, web }) => {
      const { platform, deploy, sentTo, variableKeys, variableWrites } = fakePlatform();
      await deploy(previousReleaseProgram(shape));
      expect(variableKeys()).toEqual(keys);
      const writes = variableWrites().length;
      platform.events.length = 0;

      await deploy(program(shape));

      expect(sentTo('shop.auth').slice(1)).toEqual([auth]);
      expect(sentTo('shop.web').slice(1)).toEqual([web]);
      expect(variableKeys()).toEqual([]);
      const lastPromote = Math.max(
        platform.events.indexOf('promote:shop.auth'),
        platform.events.indexOf('promote:shop.web'),
      );
      const firstDelete = platform.events.findIndex((event) =>
        event.startsWith('delete-variable:'),
      );
      expect(firstDelete).toBeGreaterThan(lastPromote);

      await deploy(program(shape));

      expect(sentTo('shop.auth')).toHaveLength(2);
      expect(sentTo('shop.web')).toHaveLength(2);
      expect(variableWrites()).toHaveLength(writes);
    },
  );

  test.each(shapes)(
    'deletes the old variables in the same deploy when the old deployments do not stop in time: $name',
    async ({ shape }) => {
      const { platform, stack, deploy, sentTo, variableKeys } = fakePlatform();
      await deploy(previousReleaseProgram(shape));
      for (const id of platform.deployments.keys()) platform.neverStop.add(id);

      await runScratch(
        stack.deploy(program(shape)).pipe(Effect.provideService(Clock.Clock, impatientClock())),
      );

      expect(variableKeys()).toEqual([]);
      expect([...platform.deployments.values()].map(({ status }) => status).sort()).toEqual([
        'running',
        'running',
        'stopping',
        'stopping',
      ]);

      for (const deployment of platform.deployments.values()) {
        if (deployment['status'] === 'stopping') deployment['status'] = 'stopped';
      }
      await deploy(program(shape));

      expect(platform.deployments.size).toBe(2);
      expect(sentTo('shop.auth')).toHaveLength(2);
    },
  );

  test.each(shapes)(
    'deletes nothing while one service fails, and finishes on the next deploy without replacing the other again: $name',
    async ({ shape, keys }) => {
      const { platform, deploy, failToDeploy, sentTo, variableKeys } = fakePlatform();
      await deploy(previousReleaseProgram(shape));
      platform.failStartOf = 'shop.web';

      await failToDeploy(program(shape));

      expect(sentTo('shop.auth')).toHaveLength(2);
      expect(variableKeys()).toEqual(keys);
      const oldWeb = [...platform.deployments.values()].find(({ id }) =>
        ['dep_1', 'dep_2'].includes(String(id)),
      );
      expect(oldWeb).toMatchObject({ status: 'running' });

      platform.failStartOf = undefined;
      await deploy(program(shape));

      expect(sentTo('shop.auth')).toHaveLength(2);
      expect(variableKeys()).toEqual([]);
      expect(platform.deployments.size).toBe(2);
    },
  );

  test.each(shapes)(
    'finishes on the next deploy, without replacing a service, when the platform refuses to delete an old variable: $name',
    async ({ shape, keys, auth, web }) => {
      const { platform, deploy, failToDeploy, sentTo, storedOn, variableKeys } = fakePlatform();
      await deploy(previousReleaseProgram(shape));
      platform.refuseDeleteOf = keys[0];

      expect(await failToDeploy(program(shape))).toContain('delete refused');

      expect(variableKeys()).toContain(String(keys[0]));
      expect(sentTo('shop.auth')).toHaveLength(2);
      expect(sentTo('shop.web')).toHaveLength(2);

      platform.refuseDeleteOf = undefined;
      await deploy(program(shape));

      expect(variableKeys()).toEqual([]);
      expect(sentTo('shop.auth')).toHaveLength(2);
      expect(sentTo('shop.web')).toHaveLength(2);
      expect<ServiceVariables[]>([storedOn('shop.auth'), storedOn('shop.web')]).toEqual([
        auth,
        web,
      ]);
    },
  );

  test('a destroy after the old release deletes its variables', async () => {
    const { deploy, destroy, variableKeys } = fakePlatform();
    await deploy(previousReleaseProgram({ template: [authUrl] }));
    expect(variableKeys()).toEqual(templateKeys);

    await destroy();

    expect(variableKeys()).toEqual([]);
  });
});

describe('a Service that uses a database', () => {
  type Databases = Readonly<Record<string, Readonly<Record<string, string>>>>;
  interface DatabaseApp {
    /** The database each input of a Service reads, by the Service's address. */
    readonly databases: Databases;
    readonly artifact?: typeof artifact;
    readonly branchId?: string;
  }
  const webReadsMain = { 'shop.web': { db: 'shop.main' } };
  const WEB_DB_URL = 'COMPOSER_SHOP_WEB_DB_URL';
  const WEB_PORT = { COMPOSER_SHOP_WEB_PORT: '3000' };
  const mainUrl = connectionStringOf('shop.main', 'direct');

  const descriptor = computeDescriptor(() => ({ workspaceId: 'ws_1', providerParams: new Map() }));
  const rawPostgresLowering = rawPostgresDescriptor(() => ({
    workspaceId: 'ws_1',
    providerParams: new Map(),
  }));

  /** The app's databases, as their own nodes lower them. */
  const declareDatabases = (app: DatabaseApp) =>
    Effect.gen(function* () {
      const addresses = [...new Set(Object.values(app.databases).flatMap(Object.values<string>))];
      const lowered = new Map<string, Readonly<Record<string, unknown>>>();
      const ctx = {
        graph: {
          root: { id: 'shop' },
          inputBindings: [],
          nodes: [],
          edges: Object.entries(app.databases).flatMap(([to, inputs]) =>
            Object.entries(inputs).map(([input, from]) => ({
              from,
              to,
              input,
              kind: 'dependency',
            })),
          ),
        },
        application: applicationOf(app),
        lowered,
      };
      for (const address of addresses) {
        if (rawPostgresLowering.kind !== 'resource') throw new Error('expected a resource');
        const node = rawPostgresNode(address, {});
        const database = (yield* rawPostgresLowering({
          ...ctx,
          id: address,
          address,
          node,
        } as unknown as LowerContext)) as LoweredResult;
        lowered.set(address, database.outputs);
      }
      return ctx;
    });

  const databaseApp = (app: DatabaseApp) =>
    Effect.gen(function* () {
      const shared = yield* declareDatabases(app);
      for (const [address, inputs] of Object.entries(app.databases)) {
        const node = compute({
          name: 'service',
          deps: Object.fromEntries(Object.keys(inputs).map((input) => [input, urlDependency()])),
          build,
        });
        const ctx = { ...shared, id: address, address, node } as unknown as LowerContext;
        const provisioned = yield* descriptor.provision(ctx);
        const serialized = yield* descriptor.serialize(ctx, provisioned, {
          service: { port: 3000 },
          inputs: Object.fromEntries(
            Object.entries(inputs).map(([input, database]) => [
              input,
              { url: shared.lowered.get(database)?.['url'] },
            ]),
          ),
        });
        yield* descriptor.deploy(ctx, provisioned, app.artifact ?? artifact, serialized);
      }
    }) as Effect.Effect<void>;

  /** What 0.47.0 declared: the connection string is one of the variables sent with the deployment. */
  const databaseAppOf047 = (app: DatabaseApp) =>
    Effect.gen(function* () {
      const { lowered } = yield* declareDatabases(app);
      for (const [address, inputs] of Object.entries(app.databases)) {
        const { appId } = yield* Prisma.App(resourceId(address), {
          project: PROJECT_ID,
          displayName: address,
          logicalId: address,
          ...(app.branchId === undefined ? {} : { branchId: app.branchId }),
        });
        const key = address.replace('.', '_').toUpperCase();
        const urls = Object.entries(inputs).map(
          ([input, database]) =>
            [
              `COMPOSER_${key}_${input.toUpperCase()}_URL`,
              lowered.get(database)?.['url'] as Output.Output<string>,
            ] as const,
        );
        const variables = {
          [`COMPOSER_${key}_PORT`]: Redacted.make('3000'),
          ...Object.fromEntries(urls.map(([name, url]) => [name, Output.map(url, Redacted.make)])),
        };
        const { names } = yield* declareServiceVariableNames(address, Object.keys(variables));
        yield* Prisma.Deployment(resourceId(address, 'deployment'), {
          app: appAfter(
            appId,
            urls.map(([, url]) => url),
          ),
          artifactPath: (app.artifact ?? artifact).path,
          artifactContentType: 'application/gzip',
          triggers: {},
          variables,
          removableVariables: { prefix: 'COMPOSER_', names },
          portMapping: { http: 3000 },
          start: true,
          promote: true,
        });
      }
    }) as Effect.Effect<void>;

  function databasePlatform() {
    const fake = fakePlatform();
    const { platform } = fake;
    const connectionsOf = (address: string) => {
      const id = [...platform.services.values()].find((s) => s['logicalId'] === address)?.['id'];
      return [...platform.connections.connections.values()].filter(
        ({ service }) => service.id === id,
      );
    };
    return {
      ...fake,
      connectionsOf,
      connected: (address: string) =>
        connectionsOf(address)
          .map(({ database, variables }) => ({ database: database.id, variables }))
          .sort((a, b) => a.database.localeCompare(b.database)),
      /** The variables of the deployment that serves the Service. */
      running: (address: string) => {
        const service = [...platform.services.values()].find((s) => s['logicalId'] === address);
        return platform.deployments.get(String(service?.['latestDeploymentId']))?.['environment'];
      },
    };
  }

  test.each([undefined, 'br_preview'])(
    'the first deploy connects it before its deployment is created, on the branch %p',
    async (branchId) => {
      const { platform, deploy, sentTo, connected, running, connectionsOf, stack } =
        databasePlatform();

      await deploy(
        databaseApp({ databases: webReadsMain, ...(branchId === undefined ? {} : { branchId }) }),
      );

      expect(connected('shop.web')).toEqual([
        { database: 'shop.main', variables: [{ key: WEB_DB_URL, endpoint: 'direct' }] },
      ]);
      expect(connectionsOf('shop.web')[0]?.name).toMatch(/^shop\.web-[0-9a-f]{12}$/);
      expect(sentTo('shop.web')).toEqual([WEB_PORT]);
      expect(running('shop.web')).toEqual({ ...WEB_PORT, [WEB_DB_URL]: mainUrl });
      expect(platform.events).toEqual(['connect:shop.main', 'create:shop.web', 'promote:shop.web']);
      const saved = stack.stored[stack.name]?.[stack.stage]?.['shop.web.connection.shop.main'];
      expect(JSON.stringify(saved)).not.toContain('postgres://');
    },
  );

  test('an unchanged deploy changes nothing', async () => {
    const { platform, deploy, sentTo, connectionsOf } = databasePlatform();
    await deploy(databaseApp({ databases: webReadsMain }));
    const before = connectionsOf('shop.web');
    platform.requests.length = 0;

    await deploy(databaseApp({ databases: webReadsMain }));

    expect(sentTo('shop.web')).toHaveLength(1);
    expect(connectionsOf('shop.web')).toEqual(before);
    expect(
      platform.requests.filter((r) => /^(POST|DELETE) .*(connections|deployments$)/.test(r)),
    ).toEqual([]);
  });

  test('a new artifact keeps the connection', async () => {
    const { platform, deploy, sentTo, running } = databasePlatform();
    await deploy(databaseApp({ databases: webReadsMain }));
    platform.events.length = 0;

    await deploy(databaseApp({ databases: webReadsMain, artifact: changedArtifact }));

    expect(platform.events).not.toContain('connect:shop.main');
    expect(sentTo('shop.web').at(-1)).toEqual(WEB_PORT);
    expect(running('shop.web')).toEqual({ ...WEB_PORT, [WEB_DB_URL]: mainUrl });
  });

  test('the upgrade from 0.47.0 moves the variable to a connection with one new deployment, and keeps the database', async () => {
    const { platform, deploy, sentTo, connected, running, storedOn } = databasePlatform();
    await deploy(databaseAppOf047({ databases: webReadsMain }));
    expect(storedOn('shop.web')).toEqual({ ...WEB_PORT, [WEB_DB_URL]: 'postgres://direct' });
    platform.events.length = 0;

    await deploy(databaseApp({ databases: webReadsMain }));

    expect(platform.events).toEqual([
      'connect:shop.main',
      'create:shop.web',
      'promote:shop.web',
      'delete:shop.web',
    ]);
    expect(sentTo('shop.web').slice(1)).toEqual([WEB_PORT]);
    expect(connected('shop.web')).toHaveLength(1);
    expect(running('shop.web')).toEqual({ ...WEB_PORT, [WEB_DB_URL]: mainUrl });

    await deploy(databaseApp({ databases: webReadsMain }));
    expect(sentTo('shop.web')).toHaveLength(2);
  });

  test('an upgrade that fails before the new deployment is live keeps the old one, and the next deploy finishes it', async () => {
    const { platform, deploy, failToDeploy, sentTo, running, connectionsOf } = databasePlatform();
    await deploy(databaseAppOf047({ databases: webReadsMain }));
    const before = running('shop.web');
    platform.failStartOf = 'shop.web';

    await failToDeploy(databaseApp({ databases: webReadsMain }));

    expect(running('shop.web')).toEqual(before);
    const [connection] = connectionsOf('shop.web');
    platform.failStartOf = undefined;
    await deploy(databaseApp({ databases: webReadsMain }));

    expect(connectionsOf('shop.web')).toEqual([connection].flatMap((c) => c ?? []));
    expect(sentTo('shop.web')).toHaveLength(3);
    expect(running('shop.web')).toEqual({ ...WEB_PORT, [WEB_DB_URL]: mainUrl });
  });

  test('two Services that share a database get a connection each', async () => {
    const { deploy, connectionsOf, running } = databasePlatform();

    await deploy(
      databaseApp({
        databases: { 'shop.web': { db: 'shop.main' }, 'shop.auth': { db: 'shop.main' } },
      }),
    );

    expect(connectionsOf('shop.web')).toHaveLength(1);
    expect(connectionsOf('shop.auth')).toHaveLength(1);
    expect(running('shop.auth')).toMatchObject({ COMPOSER_SHOP_AUTH_DB_URL: mainUrl });
  });

  test('one Service with two databases gets a connection to each, and two inputs on one database share one', async () => {
    const { deploy, connected } = databasePlatform();

    await deploy(
      databaseApp({
        databases: {
          'shop.web': { db: 'shop.main', events: 'shop.events', copy: 'shop.main' },
        },
      }),
    );

    expect(connected('shop.web')).toEqual([
      {
        database: 'shop.events',
        variables: [{ key: 'COMPOSER_SHOP_WEB_EVENTS_URL', endpoint: 'direct' }],
      },
      {
        database: 'shop.main',
        variables: [
          { key: WEB_DB_URL, endpoint: 'direct' },
          { key: 'COMPOSER_SHOP_WEB_COPY_URL', endpoint: 'direct' },
        ],
      },
    ]);
  });

  test('two inputs that swap databases swap connections in one deploy', async () => {
    const { deploy, sentTo, running, connected } = databasePlatform();
    await deploy(databaseApp({ databases: { 'shop.web': { a: 'shop.one', b: 'shop.two' } } }));

    await deploy(databaseApp({ databases: { 'shop.web': { a: 'shop.two', b: 'shop.one' } } }));

    expect(sentTo('shop.web')).toHaveLength(2);
    expect(connected('shop.web')).toHaveLength(2);
    expect(running('shop.web')).toEqual({
      ...WEB_PORT,
      COMPOSER_SHOP_WEB_A_URL: connectionStringOf('shop.two', 'direct'),
      COMPOSER_SHOP_WEB_B_URL: connectionStringOf('shop.one', 'direct'),
    });
  });

  test('a removed database leaves the Service with a deployment that no longer has the variable, before its key is deleted', async () => {
    const { platform, deploy, sentTo, running, connected } = databasePlatform();
    const both = { 'shop.web': { db: 'shop.main', events: 'shop.events' } };
    await deploy(databaseApp({ databases: both }));
    platform.events.length = 0;

    await deploy(databaseApp({ databases: webReadsMain }));

    expect(platform.events.filter((event) => event !== 'delete:shop.web')).toEqual([
      'create:shop.web',
      'promote:shop.web',
      'disconnect:shop.events',
      'delete-database:shop.events',
    ]);
    expect(sentTo('shop.web').at(-1)).toEqual({ ...WEB_PORT, COMPOSER_SHOP_WEB_EVENTS_URL: null });
    expect(running('shop.web')).toEqual({ ...WEB_PORT, [WEB_DB_URL]: mainUrl });
    expect(connected('shop.web')).toHaveLength(1);

    await deploy(databaseApp({ databases: webReadsMain }));
    expect(sentTo('shop.web')).toHaveLength(2);
  });

  test('when the deployment without a removed database fails, the running one keeps its key, and putting the database back connects it again', async () => {
    const { platform, deploy, failToDeploy, connectionsOf, running } = databasePlatform();
    const both = { 'shop.web': { db: 'shop.main', events: 'shop.events' } };
    await deploy(databaseApp({ databases: both }));
    const before = running('shop.web');
    platform.failStartOf = 'shop.web';

    await failToDeploy(databaseApp({ databases: webReadsMain }));

    expect(running('shop.web')).toEqual(before);
    expect(connectionsOf('shop.web')).toHaveLength(2);
    expect(platform.events).not.toContain('disconnect:shop.events');

    platform.failStartOf = undefined;
    await deploy(databaseApp({ databases: both }));

    expect(running('shop.web')).toEqual(before);
    expect(connectionsOf('shop.web')).toHaveLength(2);
    expect(platform.events).not.toContain('delete-database:shop.events');
  });

  test('a connection that was deleted by hand is made again, with a new deployment', async () => {
    const { platform, deploy, sentTo, connectionsOf, running } = databasePlatform();
    await deploy(databaseApp({ databases: webReadsMain }));
    platform.connections.respond(
      'DELETE',
      new URL(
        `https://api.prisma.test/v1/connections/${connectionsOf('shop.web')[0]?.id}?redeploy=false`,
      ),
      {},
    );

    await deploy(databaseApp({ databases: webReadsMain }));

    expect(sentTo('shop.web')).toHaveLength(2);
    expect(running('shop.web')).toEqual({ ...WEB_PORT, [WEB_DB_URL]: mainUrl });
  });

  test('a variable that a connection made by hand fills is not taken over', async () => {
    const { platform, deploy, failToDeploy, connectionsOf } = databasePlatform();
    await deploy(databaseApp({ databases: { 'shop.web': {} } }));
    platform.connections.respond('POST', new URL('https://api.prisma.test/v1/connections'), {
      databaseId: 'db_user',
      serviceId: 'svc_1',
      name: 'mine',
      variables: [{ key: WEB_DB_URL, endpoint: 'direct' }],
      redeploy: false,
    });

    expect(await failToDeploy(databaseApp({ databases: webReadsMain }))).toContain(
      'The Connection mine fills the variable.',
    );
    expect(connectionsOf('shop.web').map(({ name }) => name)).toEqual(['mine']);
  });

  test('a destroy deletes the deployment, then the connection, then the database', async () => {
    const { platform, deploy, destroy } = databasePlatform();
    await deploy(databaseApp({ databases: webReadsMain }));
    platform.events.length = 0;

    await destroy();

    expect(platform.events).toEqual([
      'delete:shop.web',
      'disconnect:shop.main',
      'delete-database:shop.main',
    ]);
    expect(platform.connections.connections.size).toBe(0);
    expect(platform.services.size).toBe(0);
  });

  test('0.47.0 stops while planning when it deploys the app afterwards, and changes nothing', async () => {
    const { platform, deploy, failToDeployWith047, running } = databasePlatform();
    await deploy(databaseApp({ databases: webReadsMain }));
    const before = running('shop.web');
    platform.requests.length = 0;

    expect(
      await failToDeployWith047(
        databaseAppOf047({ databases: webReadsMain, artifact: changedArtifact }),
      ),
    ).toContain("No provider is registered for resource type 'Prisma.ServiceConnection'");

    expect(platform.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
    expect(running('shop.web')).toEqual(before);
  });
});

describe('a Service that exists before the first deploy, with the address of web as its logicalId and no deployment', () => {
  const template = [authUrl, ...database];

  test('the first deploy creates no second Service and puts the first deployment on it, and an unchanged deploy changes nothing', async () => {
    for (const shape of [{}, { template }]) {
      const { platform, createService, deploy, sentTo, writes } = fakePlatform();
      const existing = await createService({ logicalId: 'shop.web' });

      await deploy(program(shape));

      expect([...platform.services.values()].map((service) => service['logicalId'])).toEqual([
        'shop.web',
        'shop.auth',
      ]);
      expect(platform.created.map(({ serviceId }) => serviceId).sort()).toEqual(
        [existing, 'svc_2'].sort(),
      );
      expect(platform.services.get(existing)?.['latestDeploymentId']).toBe(
        [...platform.deployments.values()].find((d) => d['serviceId'] === existing)?.['id'],
      );
      expect(writes().filter((request) => request === 'POST /v1/services')).toHaveLength(1);

      const before = writes();
      await deploy(program(shape));

      expect(writes()).toEqual(before);
      expect(sentTo('shop.web')).toHaveLength(1);
    }
  });

  test('a variable that a Connection made outside the deploy fills stays on the Service, with its Connection', async () => {
    const { platform, createService, deploy, sentTo, storedOn } = fakePlatform();
    const existing = await createService({ logicalId: 'shop.web' });
    platform.connections.respond('POST', new URL('https://api.prisma.test/v1/connections'), {
      databaseId: 'db_outside',
      serviceId: existing,
      // Console names its Connection after the Service.
      name: 'shop.web',
      variables: [{ key: 'DATABASE_URL', endpoint: 'direct' }],
      redeploy: false,
    });
    const connections = structuredClone([...platform.connections.connections]);

    await deploy(program());
    await deploy(program());
    await deploy(program({ webArtifact: changedArtifact }));

    // auth is the second Service here, because web existed first.
    const variables = {
      ...webVariables,
      COMPOSER_SHOP_WEB_AUTH_URL: 'https://svc_2.cdg.prisma.build',
    };
    expect(sentTo('shop.web')).toEqual([variables, variables]);
    expect(storedOn('shop.web')).toEqual({
      ...variables,
      DATABASE_URL: connectionStringOf('db_outside', 'direct'),
    });
    expect([...platform.connections.connections]).toEqual(connections);
    expect(
      platform.requests.filter(
        (request) => request.includes('/v1/connections') && !request.startsWith('GET'),
      ),
    ).toEqual([]);
  });

  test('a first deploy that failed is run again on the same Services, as it is when none existed first', async () => {
    for (const existsFirst of [true, false]) {
      const { platform, createService, deploy, failToDeploy, sentTo } = fakePlatform();
      if (existsFirst) await createService({ logicalId: 'shop.web' });
      platform.failStartOf = 'shop.web';
      expect(await failToDeploy(program())).toContain('start refused');
      platform.failStartOf = undefined;

      await deploy(program());

      expect(platform.services.size).toBe(2);
      expect(sentTo('shop.web')).toHaveLength(2);
      const web = [...platform.services.values()].find((s) => s['logicalId'] === 'shop.web');
      expect(web?.['latestDeploymentId']).toMatch(/^dep_/);
    }
  });

  test('a Service with another name is renamed to its address', async () => {
    const { platform, createService, deploy } = fakePlatform();
    const existing = await createService({ logicalId: 'shop.web', displayName: 'storefront' });

    await deploy(program());

    expect(platform.services.size).toBe(2);
    expect(platform.services.get(existing)?.['name']).toBe('shop.web');
  });

  test('a Service with the name of web and another logicalId is not used', async () => {
    const { platform, createService, deploy } = fakePlatform();
    const other = await createService({ logicalId: 'other.web', displayName: 'shop.web' });

    await deploy(program());

    expect(platform.services.size).toBe(3);
    expect(platform.created.map(({ serviceId }) => serviceId)).not.toContain(other);
  });

  test('a Service in another region than the deploy uses is refused before the deploy changes anything', async () => {
    const { createService, failToDeploy, writes } = fakePlatform();
    await createService({ logicalId: 'shop.web' });

    const message = await failToDeploy(program({ region: 'us-east-1' }));

    expect(message).toContain('Prisma App region is immutable');
    expect(writes()).toEqual([]);
  });

  test('a destroy deletes the Service with the rest of the app', async () => {
    const { platform, createService, deploy, destroy } = fakePlatform();
    await createService({ logicalId: 'shop.web' });
    await deploy(program());

    await destroy();

    expect(platform.services.size).toBe(0);
  });

  test('a preview environment does not use a Service of another Branch', async () => {
    const { platform, createService, deploy } = fakePlatform();
    const production = await createService({ logicalId: 'shop.web' });
    const preview = await createService({ logicalId: 'shop.web', branchId: 'br_preview' });

    await deploy(program({ branchId: 'br_preview' }));

    expect(platform.services.size).toBe(3);
    const deployedTo = platform.created.map(({ serviceId }) => serviceId);
    expect(deployedTo).toContain(preview);
    expect(deployedTo).not.toContain(production);
  });
});
