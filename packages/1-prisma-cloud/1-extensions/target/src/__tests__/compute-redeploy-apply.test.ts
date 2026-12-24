// Two services, deployed under the real Alchemy apply engine and the real `Prisma.App`, `Prisma.Deployment` and `Prisma.EnvironmentVariable` providers, against a fake Management API that stores each service's variables.
import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { appRoot, dependency, Load, string } from '@internal/core';
import type { LowerContext } from '@internal/core/deploy';
import { secretString } from '@internal/foundation/arktype';
import type { ManagementApiClient } from '@internal/lowering';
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
import { legacyNodeResourceId } from '../legacy-resource-ids.ts';
import { MigrateCommand } from '../migrate-command-resource.ts';
import { PgWarm } from '../pg-warm-resource.ts';
import { variable } from '../platform-variable.ts';
import { runPreflight } from '../preflight.ts';
import { rawPostgresNode } from '../raw-postgres.ts';
import { resourceId } from '../resource-ids.ts';
import { ServiceVariableNamesProvider } from '../service-variable-names.ts';
import { resourceVariables, templateVariables } from '../template-variables.ts';
import { urlVariable } from '../url-variable.ts';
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
  readonly stored: Map<string, Map<string, { readonly value: string; readonly updatedAt: string }>>;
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
  /** The service whose variables the platform refuses to list. */
  refuseListOf: string | undefined;
  /** How often something was set, which gives each change its own time. */
  changes: number;
}

const changedNow = (platform: FakePlatform): string =>
  new Date(Date.parse(CREATED_AT) + 1000 * ++platform.changes).toISOString();

function record(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? { ...body } : {};
}

const refused = (message: string) =>
  Response.json({ error: { code: 'refused', message } }, { status: 400 });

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
    if (method === 'DELETE' && action === undefined) {
      if (platform.refuseServiceDelete) return refused('service delete refused');
      platform.services.delete(String(service['id']));
      return new Response(null, { status: 204 });
    }
    const stored = platform.stored.get(String(service['id'])) ?? new Map();
    if (method === 'GET' && action === '/variables') {
      if (service['logicalId'] === platform.refuseListOf) return refused('list refused');
      const received = (
        key: string,
        updatedAt: unknown,
        source: object,
        isManagedBySystem = false,
      ) => ({
        key,
        isManagedBySystem,
        updatedAt,
        source,
      });
      return page([
        ...[...stored].map(([key, { updatedAt }]) =>
          received(key, updatedAt, { type: 'service', serviceId: service['id'] }),
        ),
        ...[...platform.variables.values()]
          .filter(({ key }) => !stored.has(String(key)))
          .filter(({ key, inGroup }) => !(inGroup && platform.variables.has(`user_${key}`)))
          .map(({ key, updatedAt, isManagedBySystem, inGroup }) =>
            received(
              String(key),
              updatedAt,
              inGroup ? { type: 'group', group: 'production' } : { type: 'override' },
              isManagedBySystem === true,
            ),
          ),
      ]);
    }
    if (method === 'GET' && action === '/deployments') {
      return page(
        [...platform.deployments.values()].filter((d) => d['serviceId'] === service['id']),
      );
    }
    if (method === 'POST' && action === '/deployments') {
      const variables = record(sent['variables']) as ServiceVariables;
      platform.created.push({ serviceId: service['id'], variables });
      for (const [key, value] of Object.entries(variables)) {
        if (value === null) stored.delete(key);
        else stored.set(key, { value, updatedAt: changedNow(platform) });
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
  const platform: FakePlatform = {
    services: new Map(),
    deployments: new Map(),
    created: [],
    stored: new Map(),
    variables: new Map(),
    requests: [],
    events: [],
    authCreateWaitsForWeb: undefined,
    failStartOf: undefined,
    neverStop: new Set(),
    failMigration: false,
    refuseDeleteOf: undefined,
    refuseServiceDelete: false,
    refuseListOf: undefined,
    changes: 0,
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
        delete: () => Effect.void,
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
        ServiceVariableNamesProvider(),
        databaseProviders,
      ),
    ),
    Layer.provideMerge(api),
  );
  const stack = scratchStack(
    { providers, dev: false, wrapState: migrateRowsOnRead },
    'compute-redeploy',
  );
  const serviceIdOf = (address: string) =>
    [...platform.services.values()].find((s) => s['logicalId'] === address)?.['id'];
  /** The variables of each deployment created for the service, in order. */
  const sentTo = (address: string) =>
    platform.created
      .filter(({ serviceId }) => serviceId === serviceIdOf(address))
      .map(({ variables }) => variables);
  return {
    platform,
    sentTo,
    storedOn: (address: string) =>
      Object.fromEntries(
        [...(platform.stored.get(String(serviceIdOf(address))) ?? [])].map(([key, { value }]) => [
          key,
          value,
        ]),
      ),
    /** The user sets a variable for the whole branch. */
    setOnBranch: (key: string, { managed = false } = {}) =>
      platform.variables.set(`user_${key}`, {
        id: `user_${key}`,
        key,
        isManagedBySystem: managed,
        updatedAt: changedNow(platform),
      }),
    /** The user sets a variable in the group the branch receives. An override of the same name on the branch hides it. */
    setInGroup: (key: string) =>
      platform.variables.set(`group_${key}`, {
        id: `group_${key}`,
        key,
        inGroup: true,
        updatedAt: changedNow(platform),
      }),
    removeFromBranch: (key: string) => platform.variables.delete(`user_${key}`),
    /** The user sets a variable on one service in Console, which redeploys it outside Composer. */
    setOnService: (address: string, key: string, value: string) =>
      platform.stored
        .get(String(serviceIdOf(address)))
        ?.set(key, { value, updatedAt: changedNow(platform) }),
    removeFromService: (address: string, key: string) =>
      platform.stored.get(String(serviceIdOf(address)))?.delete(key),
    variableKeys: () => [...platform.variables.values()].map(({ key }) => String(key)).sort(),
    variableWrites: () =>
      platform.requests.filter((request) => /^(POST|PATCH) .*environment-variables/.test(request)),
    stack,
    deploy: (effect: Effect.Effect<void>) => runScratch(stack.deploy(effect)),
    /** Runs a deploy that must fail, and returns the failure's text. */
    failToDeploy: async (effect: Effect.Effect<void>) => {
      const exit = await runScratch(Effect.exit(stack.deploy(effect)));
      if (Exit.isSuccess(exit)) throw new Error('expected the deploy to fail');
      return Cause.pretty(exit.cause);
    },
    destroy: () => runScratch(stack.destroy()),
    /** Deploy state as a release without the fingerprint left it. */
    forgetReceivedVariables: () => {
      for (const row of Object.values(stack.stored[stack.name]?.[stack.stage] ?? {})) {
        if (row.attr !== undefined) delete row.attr['receivedVariablesHash'];
      }
    },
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

const authReadingStripeKey = compute({
  name: 'auth',
  deps: {},
  input: type({ stripeKey: secretString() }),
  build,
});
const webReadingStripeKey = compute({
  name: 'web',
  deps: { auth: urlDependency() },
  input: type({ stripeKey: secretString() }),
  build,
});

const descriptor = computeDescriptor(() => ({ workspaceId: 'ws_1', providerParams: new Map() }));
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
  /** What the deploy check handed the lowering. */
  readonly preflight?: string | undefined;
  /** Whether web reads STRIPE_SECRET_KEY through its input. */
  readonly readsStripeKey?: boolean;
  /** Whether auth does. */
  readonly authReadsStripeKey?: boolean;
  /** Lowered as under `prisma dev`. */
  readonly branchless?: boolean;
}

const applicationOf = ({ branchId, branchless = false }: Shape) => ({
  projectId: PROJECT_ID,
  branchId,
  defaultBranchId: branchId === undefined ? BRANCH_ID : undefined,
  branchless,
});

const graphOf = ({ template = [], ...shape }: Shape) => ({
  root: { id: 'shop' },
  inputBindings: [
    ...(shape.readsStripeKey ? ['shop.web'] : []),
    ...(shape.authReadsStripeKey ? ['shop.auth'] : []),
  ].map((serviceAddress) => ({
    serviceAddress,
    binding: { stripeKey: secretVariable('STRIPE_SECRET_KEY') },
  })),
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
    const web = shape.readsStripeKey
      ? webReadingStripeKey
      : webReading(isTemplate ? reads : ['auth', ...reads]);
    const authCtx = ctxOf('shop.auth', shape.authReadsStripeKey ? authReadingStripeKey : auth);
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
  DATABASE_URL: 'postgres://direct',
  DATABASE_URL_POOLED: 'postgres://pooled',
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

describe('a variable the user sets on Prisma Cloud', () => {
  const templateApp = () => program({ template: [authUrl] });
  const readByWeb = (shape: Shape = {}) => program({ readsStripeKey: true, ...shape });

  const countsAfterTwoDeploys = async (
    { deploy, sentTo }: Pick<ReturnType<typeof fakePlatform>, 'deploy' | 'sentTo'>,
    app: () => Effect.Effect<void>,
  ) => {
    await deploy(app());
    await deploy(app());
    return [sentTo('shop.auth').length, sentTo('shop.web').length];
  };

  test('replaces every Service of a template app once when it is added, changed and removed, with the same artifact', async () => {
    const platform = fakePlatform();
    expect(await countsAfterTwoDeploys(platform, templateApp)).toEqual([1, 1]);

    platform.setOnBranch('GREETING');
    expect(await countsAfterTwoDeploys(platform, templateApp)).toEqual([2, 2]);

    platform.setOnBranch('GREETING');
    expect(await countsAfterTwoDeploys(platform, templateApp)).toEqual([3, 3]);

    platform.removeFromBranch('GREETING');
    expect(await countsAfterTwoDeploys(platform, templateApp)).toEqual([4, 4]);
  });

  test('replaces nothing in an app in Composer code when no service reads it through its input', async () => {
    const platform = fakePlatform();
    await platform.deploy(program());

    platform.setOnBranch('GREETING');
    expect(await countsAfterTwoDeploys(platform, program)).toEqual([1, 1]);

    platform.setOnBranch('GREETING');
    expect(await countsAfterTwoDeploys(platform, program)).toEqual([1, 1]);

    platform.removeFromBranch('GREETING');
    expect(await countsAfterTwoDeploys(platform, program)).toEqual([1, 1]);
  });

  test('on the first deploy after an upgrade, replaces each service with something to compare once, and no other', async () => {
    const platform = fakePlatform();
    const app = () => program({ readsStripeKey: true });
    await platform.deploy(app());
    platform.forgetReceivedVariables();
    expect(await countsAfterTwoDeploys(platform, app)).toEqual([1, 2]);

    platform.setOnService('shop.auth', 'GREETING', 'hello');
    expect(await countsAfterTwoDeploys(platform, app)).toEqual([2, 2]);

    const template = fakePlatform();
    await template.deploy(templateApp());
    template.forgetReceivedVariables();
    expect(await countsAfterTwoDeploys(template, templateApp)).toEqual([2, 2]);
  });

  test('that one service reads through its input replaces only that service, once when it is set and once when it is changed', async () => {
    const { deploy, sentTo, setOnBranch } = fakePlatform();
    await deploy(readByWeb());

    for (const deployments of [2, 3]) {
      setOnBranch('STRIPE_SECRET_KEY');
      await deploy(readByWeb());
      await deploy(readByWeb());
      expect(sentTo('shop.web')).toHaveLength(deployments);
    }

    expect(sentTo('shop.auth')).toHaveLength(1);
  });

  test('that both services read through their input replaces both', async () => {
    const { deploy, sentTo, setOnBranch } = fakePlatform();
    await deploy(readByWeb({ authReadsStripeKey: true }));

    setOnBranch('STRIPE_SECRET_KEY');
    await deploy(readByWeb({ authReadsStripeKey: true }));

    expect(sentTo('shop.web')).toHaveLength(2);
    expect(sentTo('shop.auth')).toHaveLength(2);
  });

  for (const [address, other] of [
    ['shop.web', 'shop.auth'],
    ['shop.auth', 'shop.web'],
  ] as const) {
    test(`that web reads through its input, set on ${address} itself, replaces ${address} only`, async () => {
      const { deploy, sentTo, setOnBranch, setOnService } = fakePlatform();
      setOnBranch('STRIPE_SECRET_KEY');
      await deploy(readByWeb());

      setOnService(address, 'STRIPE_SECRET_KEY', 'sk_test');
      await deploy(readByWeb());
      await deploy(readByWeb());

      expect(sentTo(address)).toHaveLength(2);
      expect(sentTo(other)).toHaveLength(1);
    });
  }

  test('that no service reads through its input, set on one service, replaces that service once and stays there', async () => {
    const { deploy, sentTo, setOnService, removeFromService, storedOn } = fakePlatform();
    await deploy(program());

    setOnService('shop.web', 'GREETING', 'hello');
    await deploy(program());
    await deploy(program());

    expect(sentTo('shop.web')).toHaveLength(2);
    expect(sentTo('shop.auth')).toHaveLength(1);
    expect(storedOn('shop.web')).toEqual({ ...webVariables, GREETING: 'hello' });

    removeFromService('shop.web', 'GREETING');
    await deploy(program());
    await deploy(program());
    expect(sentTo('shop.web')).toHaveLength(3);
    expect(sentTo('shop.auth')).toHaveLength(1);
  });

  test('replaces the service and stays there under a name that Composer removed in the deploy before', async () => {
    const { deploy, sentTo, setOnService, storedOn } = fakePlatform();
    await deploy(program({ template: [authUrl, ...database] }));
    await deploy(templateApp());
    expect(storedOn('shop.web')).not.toHaveProperty('DATABASE_URL');

    setOnService('shop.web', 'DATABASE_URL', 'postgres://user');
    await deploy(templateApp());
    await deploy(templateApp());

    expect(sentTo('shop.web')).toHaveLength(3);
    expect(sentTo('shop.auth')).toHaveLength(2);
    expect(storedOn('shop.web')).toHaveProperty('DATABASE_URL', 'postgres://user');
  });

  test('that a left-out file had set replaces its service when it is set and when it is changed, with the same artifact', async () => {
    const { deploy, sentTo, setOnBranch } = fakePlatform();
    const deployWithoutFile = async () =>
      deploy(program({ preflight: await leftOutOf('shop.web', { declared: false }) }));
    await deployWithoutFile();

    for (const deployments of [2, 3]) {
      setOnBranch('STRIPE_SECRET_KEY');
      await deployWithoutFile();
      await deployWithoutFile();
      expect(sentTo('shop.web')).toHaveLength(deployments);
    }
  });

  test('that web reads through its input and a left-out file of auth had set replaces both', async () => {
    const { deploy, sentTo, setOnBranch } = fakePlatform();
    const preflight = await leftOutOf('shop.auth', { declared: true });
    setOnBranch('STRIPE_SECRET_KEY');
    await deploy(readByWeb({ preflight }));

    setOnBranch('STRIPE_SECRET_KEY');
    await deploy(readByWeb({ preflight }));
    await deploy(readByWeb({ preflight }));

    expect(sentTo('shop.web')).toHaveLength(2);
    expect(sentTo('shop.auth')).toHaveLength(2);
  });

  test('changed in its group replaces every service, and nothing while an override on the branch hides it', async () => {
    const { deploy, sentTo, setInGroup, setOnBranch } = fakePlatform();
    const deploymentsAfterDeploy = async () => {
      await deploy(templateApp());
      return [sentTo('shop.auth').length, sentTo('shop.web').length];
    };
    setInGroup('GREETING');
    expect(await deploymentsAfterDeploy()).toEqual([1, 1]);
    setInGroup('GREETING');
    expect(await deploymentsAfterDeploy()).toEqual([2, 2]);
    setOnBranch('GREETING');
    expect(await deploymentsAfterDeploy()).toEqual([3, 3]);

    setInGroup('GREETING');
    expect(await deploymentsAfterDeploy()).toEqual([3, 3]);
  });

  test('replaces nothing when Prisma Cloud manages the variable itself', async () => {
    const { deploy, sentTo, setOnBranch } = fakePlatform();
    await deploy(templateApp());

    setOnBranch('DATABASE_URL', { managed: true });
    await deploy(templateApp());

    expect(sentTo('shop.web')).toHaveLength(1);
    expect(sentTo('shop.auth')).toHaveLength(1);
  });

  for (const [kind, changed, forget] of [
    ['a service that did not change', {}, false],
    ['a service whose own variables also changed', { reads: ['billing'] }, false],
    ['a service with no recorded fingerprint, as after an upgrade', {}, true],
  ] as const) {
    test(`stops the deploy before it changes anything when the platform refuses to list the variables of ${kind}`, async () => {
      const { platform, deploy, failToDeploy, forgetReceivedVariables } = fakePlatform();
      await deploy(program());
      if (forget) forgetReceivedVariables();
      platform.refuseListOf = 'shop.web';
      const requests = platform.requests.length;

      expect(await failToDeploy(program({ authArtifact: changedArtifact, ...changed }))).toContain(
        "Composer could not check which variables the service receives for 'shop.web.deployment' (service ID 'svc_2'): GET /v1/services/svc_2/variables answered HTTP 400",
      );

      expect(
        platform.requests.slice(requests).filter((request) => !request.startsWith('GET ')),
      ).toEqual([]);
    });
  }

  test('reaches the service whose deployment failed to start on the next deploy, which replaces no other', async () => {
    const { platform, deploy, failToDeploy, sentTo, setOnBranch } = fakePlatform();
    await deploy(templateApp());
    setOnBranch('GREETING');
    platform.failStartOf = 'shop.web';
    expect(await failToDeploy(templateApp())).toContain('start refused');
    expect([sentTo('shop.auth').length, sentTo('shop.web').length]).toEqual([2, 2]);
    platform.failStartOf = undefined;

    await deploy(templateApp());
    expect([sentTo('shop.auth').length, sentTo('shop.web').length]).toEqual([2, 3]);

    await deploy(templateApp());
    expect([sentTo('shop.auth').length, sentTo('shop.web').length]).toEqual([2, 3]);
  });

  test('replaces every Service once more after the app drops an entry whose variable had hidden it, and then nothing', async () => {
    const { deploy, sentTo, setOnBranch } = fakePlatform();
    setOnBranch('DATABASE_URL');
    await deploy(program({ template: [authUrl, ...database] }));

    for (const deployments of [2, 3, 3]) {
      await deploy(templateApp());
      expect(sentTo('shop.auth')).toHaveLength(deployments);
      expect(sentTo('shop.web')).toHaveLength(deployments);
    }
  });

  test('is not looked for under `prisma dev`, which stores no variables on a service', async () => {
    const { platform, deploy } = fakePlatform();

    await deploy(program({ branchless: true }));

    expect(platform.requests.filter((request) => request.endsWith('/variables'))).toEqual([]);
  });
});

/** What the real preflight hands the lowering when a file left out of the service's bundle had set STRIPE_SECRET_KEY, which the branch receives. */
async function leftOutOf(
  address: string,
  { declared }: { readonly declared: boolean },
): Promise<string | undefined> {
  const graph = Load(
    appRoot('shop', ({ provision }) => {
      if (!declared) {
        provision(compute({ name: 'web', deps: {}, build }));
        return;
      }
      const stripeKey = provision(variable.secret({ name: 'STRIPE_SECRET_KEY' }));
      provision(
        compute({ name: 'web', deps: {}, input: type({ stripeKey: secretString() }), build }),
        { input: { stripeKey } },
      );
    }),
  );
  const received = { key: 'STRIPE_SECRET_KEY', updatedAt: CREATED_AT, isManagedBySystem: false };
  const client = {
    GET: async () => ({
      data: { data: [received], pagination: { nextCursor: null, hasMore: false } },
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
      leftOutVariables: { [address]: [{ name: 'STRIPE_SECRET_KEY', file: '.env' }] },
    },
    { client },
  );
  return serializeDeployPreflightPayload(checked);
}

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
  const everyTemplateVariable = { ...templateUrl, ...templateDatabase };

  test('every Service receives every template variable, with no marker', async () => {
    const { deploy, sentTo } = fakePlatform();

    await deploy(program({ template }));
    await deploy(program({ template }));

    expect(sentTo('shop.auth')).toEqual([{ ...authVariables, ...everyTemplateVariable }]);
    expect(sentTo('shop.web')).toEqual([
      { COMPOSER_SHOP_WEB_PORT: '3000', ...everyTemplateVariable },
    ]);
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
