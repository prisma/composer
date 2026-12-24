import { expect, test } from 'bun:test';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import * as Prisma from '../exports/index.ts';
import { data, fakeManagementApi, page, routingUrl } from '../testing/fake-management-api.ts';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';

/**
 * What a deploy writes to state, by resource. Existing deployments hold these
 * names: renaming one loses the value they stored under the old name. They are
 * written out here, and not read from the resources, so that a rename fails.
 */
const PERSISTED: Record<string, { type: string; attributes: string[] }> = {
  project: {
    type: 'Prisma.Project',
    attributes: [
      'accelerateConnectionString',
      'createdAt',
      'databaseId',
      'defaultConnectionId',
      'defaultRegion',
      'directConnectionString',
      'host',
      'password',
      'pooledConnectionString',
      'projectId',
      'projectName',
      'user',
      'workspaceId',
    ],
  },
  database: {
    type: 'Prisma.Database',
    attributes: [
      'accelerateConnectionString',
      'branchId',
      'createdAt',
      'databaseId',
      'databaseName',
      'defaultConnectionId',
      'directConnectionString',
      'host',
      'isDefault',
      'logicalId',
      'password',
      'pooledConnectionString',
      'projectId',
      'region',
      'status',
      'user',
    ],
  },
  connection: {
    type: 'Prisma.Connection',
    attributes: [
      'accelerateConnectionString',
      'connectionId',
      'connectionName',
      'createdAt',
      'databaseId',
      'databaseUrl',
      'directConnectionString',
      'host',
      'kind',
      'origin',
      'password',
      'pooledConnectionString',
      'pooledOrigin',
      'user',
    ],
  },
  app: {
    type: 'Prisma.App',
    attributes: [
      'appEndpointDomain',
      'appId',
      'branchId',
      'createdAt',
      'latestDeploymentId',
      'logicalId',
      'name',
      'projectId',
      'regionId',
    ],
  },
  deployment: {
    type: 'Prisma.Deployment',
    attributes: [
      'appEndpointDomain',
      'appId',
      'artifactHash',
      'createdAt',
      'deploymentId',
      'foundryVersionId',
      'previewDomain',
      'receivedVariablesHash',
      'status',
      'triggersHash',
      'variableNames',
      'variablesHash',
    ],
  },
  variable: {
    type: 'Prisma.EnvironmentVariable',
    attributes: [
      'branchId',
      'class',
      'createdAt',
      'environmentVariableId',
      'isManagedBySystem',
      'key',
      'projectId',
      'updatedAt',
      'value',
      'valueKid',
    ],
  },
  bucket: {
    type: 'Prisma.Bucket',
    attributes: ['bucketId', 'createdAt', 'logicalId', 'name', 'projectId'],
  },
  bucketKey: {
    type: 'Prisma.BucketAccessKey',
    attributes: [
      'accessKeyId',
      'bucketAccessKeyId',
      'bucketId',
      'bucketName',
      'endpoint',
      'secretAccessKey',
    ],
  },
  domain: {
    type: 'Prisma.CustomDomain',
    attributes: [
      'appId',
      'certExpiresAt',
      'createdAt',
      'customDomainId',
      'dnsRecords',
      'failureCategory',
      'failureReason',
      'foundryStatus',
      'hostname',
      'status',
      'updatedAt',
    ],
  },
  url: {
    type: 'Prisma.RoutingUrl',
    attributes: [
      'branchId',
      'certificateFailureReason',
      'conditions',
      'customDomainSyncError',
      'firstUnmetCondition',
      'heldBy',
      'hostname',
      'logicalId',
      'ownershipExpiry',
      'records',
      'routingUrlId',
      'serviceId',
      'setupUrl',
      'state',
      'status',
    ],
  },
};

/**
 * SHA-256 of `{"salt":"alchemy/Prisma.Deployment/triggers/v1","triggers":{"FLAG":"on"}}`,
 * computed outside this package. A deployment is replaced when its stored
 * fingerprint differs, so changing the salt replaces every deployment.
 */
const TRIGGERS_HASH = '0f7fbd08df00ee76b81b32d8f771ec1c2a00fc6d816b87460a7549c3fe2da14b';

/** SHA-256 of `{"salt":"alchemy/Prisma.Deployment/variables/v1","variables":{"FLAG":"on"}}`, computed outside this package. */
const VARIABLES_HASH = '9fc09353fb5ec8fbe5c7f4e569d46680afcea61531eb6b2de1cb6d2369a8a8d7';

/** SHA-256 of `{"receivedVariables":{"GREETING":"2026-12-01T00:00:00.000Z"}}`, computed outside this package. */
const RECEIVED_VARIABLES_HASH = 'e670013a8d8d4fd40d58a12b506389c8070d6f03f8b4c8d994738aba306074f4';

const API = 'https://api.prisma.test';

/** One received variable of each kind that the fingerprint must not count: managed, ignored, sent by Composer, with the removable prefix, and removed by the create. */
const LEFT_OUT_OF_THE_FINGERPRINT = [
  { key: 'MANAGED', isManagedBySystem: true, source: { type: 'group', group: 'production' } },
  { key: 'IGNORED', isManagedBySystem: false, source: { type: 'group', group: 'production' } },
  { key: 'FLAG', isManagedBySystem: false, source: { type: 'service', serviceId: 'app_1' } },
  { key: 'COMPOSER_OLD', isManagedBySystem: false, source: { type: 'override' } },
  { key: 'OLD_URL', isManagedBySystem: false, source: { type: 'service', serviceId: 'app_1' } },
].map((variable) => ({ ...variable, updatedAt: '2026-12-01T00:00:00.000Z' }));
const CREATED_AT = '2026-12-01T00:00:00.000Z';
const ref = (collection: string, id: string) => ({
  id,
  url: `${API}/v1/${collection}/${id}`,
  name: id,
});

const secretConnection = {
  ...ref('connections', 'con_1'),
  type: 'connection',
  createdAt: CREATED_AT,
  kind: 'postgres',
  endpoints: {
    direct: { host: 'db.test', port: 5432, connectionString: 'postgres://u:p@db.test/main' },
    pooled: { host: 'pool.test', port: 5432, connectionString: 'postgres://u:p@pool.test/main' },
  },
  database: ref('databases', 'db_1'),
};
const project = {
  ...ref('projects', 'proj_1'),
  type: 'project',
  name: 'shop',
  createdAt: CREATED_AT,
  defaultRegion: 'us-east-1',
  logicalId: null,
  workspace: ref('workspaces', 'ws_1'),
};
const database = {
  ...ref('databases', 'db_1'),
  type: 'database',
  name: 'main',
  status: 'ready',
  createdAt: CREATED_AT,
  isDefault: false,
  defaultConnectionId: 'con_1',
  connections: [secretConnection],
  project: ref('projects', 'proj_1'),
  region: { id: 'us-east-1', name: 'US East' },
  source: { type: 'empty' },
  branchId: 'br_1',
  logicalId: 'database',
  apiKeys: [],
  connectionString: null,
  directConnection: null,
};
const app = {
  ...ref('services', 'app_1'),
  type: 'app',
  name: 'web',
  region: { id: 'us-east-1', name: 'US East' },
  projectId: 'proj_1',
  branchId: 'br_1',
  latestDeploymentId: null,
  appEndpointDomain: 'https://app.prisma.build',
  createdAt: CREATED_AT,
  logicalId: 'app',
};
const deployment = {
  ...ref('deployments', 'dep_1'),
  type: 'deployment',
  foundryVersionId: 'ver_1',
  status: 'new',
  previewDomain: null,
  createdAt: CREATED_AT,
};

const responses: Record<string, () => Response> = {
  'GET /v1/projects': () => page([]),
  'POST /v1/projects': () => data(project),
  'GET /v1/projects/proj_1/databases': () => page([]),
  'GET /v1/projects/proj_1/branches': () =>
    page([
      {
        ...ref('branches', 'br_1'),
        type: 'branch',
        gitName: 'main',
        isDefault: true,
        role: 'production',
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        project: ref('projects', 'proj_1'),
      },
    ]),
  'GET /v1/databases': () => page([]),
  'POST /v1/databases': () => data(database),
  'GET /v1/databases/db_1/connections': () => page([]),
  'POST /v1/connections': () => data(secretConnection),
  'GET /v1/services': () => page([]),
  'POST /v1/services': () => data(app),
  'GET /v1/services/app_1': () => data(app),
  'GET /v1/services/app_1/deployments': () => page([]),
  'GET /v1/services/app_1/variables': () =>
    page([
      {
        key: 'GREETING',
        isManagedBySystem: false,
        updatedAt: CREATED_AT,
        source: { type: 'group', group: 'production' },
      },
      ...LEFT_OUT_OF_THE_FINGERPRINT,
    ]),
  'POST /v1/services/app_1/deployments': () =>
    data({ ...deployment, uploadUrl: `${API}/upload/dep_1` }),
  'POST /v1/services/app_1/promote': () =>
    data({ appEndpointDomain: app.appEndpointDomain, reassignedDomains: 0 }),
  'GET /v1/deployments/dep_1': () => data(deployment),
  'PUT /upload/dep_1': () => new Response(null),
  'GET /v1/environment-variables': () => page([]),
  'POST /v1/environment-variables': () =>
    data({
      ...ref('environment-variables', 'var_1'),
      type: 'environment-variable',
      projectId: 'proj_1',
      branchId: null,
      class: 'production',
      key: 'TOKEN',
      valueKid: 'kid_1',
      isManagedBySystem: false,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    }),
  'GET /v1/buckets': () => page([]),
  'POST /v1/buckets': () =>
    data({
      ...ref('buckets', 'bkt_1'),
      type: 'bucket',
      project: ref('projects', 'proj_1'),
      branchId: 'br_1',
      createdAt: CREATED_AT,
      logicalId: 'bucket',
    }),
  'GET /v1/buckets/bkt_1/keys': () => page([]),
  'POST /v1/buckets/bkt_1/keys': () =>
    data({
      id: 'key_1',
      type: 'bucket-key',
      name: 'key',
      role: 'read_write',
      createdAt: CREATED_AT,
      accessKeyId: 'access',
      secretAccessKey: 'secret',
      endpoint: 'https://s3.prisma.test',
      bucketName: 'provider-bucket',
    }),
  'GET /v1/projects/proj_1/branches/br_1/urls': () => page([]),
  'POST /v1/services/app_1/urls': () =>
    Response.json(
      {
        data: routingUrl({
          id: 'url_1',
          serviceId: 'app_1',
          hostname: 'www.example.test',
          logicalId: 'url',
        }),
      },
      { status: 201 },
    ),
  'GET /v1/apps/app_1/domains': () => page([]),
  'POST /v1/apps/app_1/domains': () =>
    Response.json(
      {
        data: {
          ...ref('domains', 'dom_1'),
          type: 'custom-domain',
          hostname: 'app.example.test',
          appId: 'app_1',
          status: 'pending_dns',
          foundryStatus: 'pending',
          failureReason: null,
          failureCategory: null,
          certExpiresAt: null,
          dnsRecords: [],
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
        },
      },
      { status: 201 },
    ),
};

const api = fakeManagementApi(({ method, path }) => {
  const route = `${method} ${path.split('?')[0]}`;
  const respond = responses[route];
  return Effect.succeed(
    respond?.() ?? Response.json({ error: { code: 'unhandled', message: route } }, { status: 400 }),
  );
});

const providers = Layer.effect(
  Prisma.Providers,
  Provider.collection([
    Prisma.Project,
    Prisma.Database,
    Prisma.Connection,
    Prisma.App,
    Prisma.Deployment,
    Prisma.EnvironmentVariable,
    Prisma.Bucket,
    Prisma.BucketAccessKey,
    Prisma.CustomDomain,
    ...Prisma.RoutingUrlResources,
  ]),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Prisma.ProjectProvider(),
      Prisma.DatabaseProvider(),
      Prisma.ConnectionProvider(),
      Prisma.AppProvider(),
      Prisma.DeploymentProvider(),
      Prisma.EnvironmentVariableProvider(),
      Prisma.BucketProvider(),
      Prisma.BucketAccessKeyProvider(),
      Prisma.CustomDomainProvider(),
      Prisma.RoutingUrlProvider(),
    ),
  ),
  Layer.provideMerge(Prisma.PrismaClientLive),
  Layer.provideMerge(
    Layer.succeed(
      Prisma.PrismaEnvironment,
      Effect.succeed({
        type: 'serviceToken' as const,
        source: { type: 'env' },
        serviceToken: Redacted.make('fake-token'),
        baseUrl: API,
      }),
    ),
  ),
  Layer.provideMerge(api),
);

test('the type ids, attribute names and fingerprints in deploy state stay the same', async () => {
  const stack = scratchStack({ providers }, 'persisted-state');
  await runScratch(
    stack.deploy(
      Effect.gen(function* () {
        const project = yield* Prisma.Project('project', { name: 'shop', createDatabase: false });
        const db = yield* Prisma.Database('database', { project, name: 'main' });
        yield* Prisma.Connection('connection', { database: db });
        const service = yield* Prisma.App('app', { project, displayName: 'web' });
        yield* Prisma.Deployment('deployment', {
          app: service,
          artifactPath: import.meta.path,
          triggers: { FLAG: 'on' },
          variables: { FLAG: Redacted.make('on') },
          removableVariables: { prefix: 'COMPOSER_', names: ['OLD_URL'] },
          replaceWhenReceivedVariablesChange: { ignoredNames: ['IGNORED'] },
        });
        yield* Prisma.EnvironmentVariable('variable', {
          project,
          class: 'production',
          key: 'TOKEN',
          value: Redacted.make('secret'),
        });
        const bucket = yield* Prisma.Bucket('bucket', { project });
        yield* Prisma.BucketAccessKey('bucketKey', { bucket, role: 'read_write' });
        yield* Prisma.CustomDomain('domain', { app: service, hostname: 'app.example.test' });
        yield* Prisma.RoutingUrl('url', {
          app: service,
          hostname: 'www.example.test',
          logicalId: 'url',
        }).pipe(Effect.orDie);
      }),
    ),
  );

  const rows = stack.stored[stack.name]?.[stack.stage] ?? {};
  const persisted = Object.fromEntries(
    Object.entries(rows).map(([fqn, row]) => [
      fqn,
      { type: row.resourceType, attributes: Object.keys(row.attr ?? {}).sort() },
    ]),
  );
  expect(persisted).toEqual(PERSISTED);
  expect(Redacted.value<string>(rows['deployment']?.attr?.['triggersHash'])).toBe(TRIGGERS_HASH);
  expect(Redacted.value<string>(rows['deployment']?.attr?.['variablesHash'])).toBe(VARIABLES_HASH);
  expect(rows['deployment']?.attr?.['variableNames']).toEqual(['FLAG']);
  expect(rows['deployment']?.attr?.['receivedVariablesHash']).toBe(RECEIVED_VARIABLES_HASH);
});
