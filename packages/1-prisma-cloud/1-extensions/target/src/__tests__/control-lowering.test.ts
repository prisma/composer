import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Contract } from '@internal/core';
import type { ContainerInstance, NodeDescriptor } from '@internal/core/config';
import type { DeploymentResult, LowerContext, LoweredResult, Outputs } from '@internal/core/deploy';
// Import the REAL modules the mocks below stub, so each mock can spread them.
// This matters beyond convenience: `bun test` runs every test file in ONE
// process and `mock.module` is process-global. When the real module is already
// loaded, bun patches the listed exports in place and every other export
// survives for sibling test files; when it is NOT yet loaded, the factory
// REPLACES the module and a sibling's import of an unlisted export throws.
// Static-importing the real module here forces the survivable patch-in-place
// mode regardless of the (filesystem-dependent) test-file order.
import * as RealDevEmulators from '@internal/dev-emulators';
import { field, secretString } from '@internal/foundation/arktype';
import * as RealLocalTarget from '@internal/local-target';
import * as RealPrismaAlchemy from '@internal/lowering';
import * as RealAlchemyPrisma from '@internal/prisma-provider';
import * as Alchemy from 'alchemy';
import { AdoptPolicy } from 'alchemy/AdoptPolicy';
import * as RealOutput from 'alchemy/Output';
import { type FormerId, RenamePolicy } from 'alchemy/Rename';
import { type } from 'arktype';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import { PRISMA_CLOUD_EXTENSION_ID, PrismaCloudContainer } from '../container.ts';
import { serializeDevPreflightPayload } from '../control/preflight-payload.ts';
import type { ComputeProvisioned, ComputeSerialized } from '../descriptors/compute.ts';
import { computeDescriptor } from '../descriptors/compute.ts';
import type { S3StoreSerialized } from '../descriptors/s3-store.ts';
// shared.ts's only @internal/lowering import is type-only, so pulling
// projectIdOf in statically doesn't drag the mocked runtime module in early.
import {
  type CloudApplication,
  type ProviderParam,
  projectIdOf,
  type ResolvedCloudOptions,
} from '../descriptors/shared.ts';
import * as RealGeneratedParam from '../generated-param-resource.ts';
import * as RealMigrateCommand from '../migrate-command-resource.ts';
import * as RealOrmMigration from '../orm-migration-resource.ts';
import * as RealPgWarm from '../pg-warm-resource.ts';
import * as RealS3Credentials from '../s3-credentials-resource.ts';
import { resourceVariables } from '../template-variables.ts';
import { urlVariable } from '../url-variable.ts';
import { scopedFakes } from './scoped-fakes.ts';

// Stub the provider layer AND alchemy/Output so the compute target's data
// flow (id derivation, props threading, outputs shape) runs purely — no
// Alchemy engine, no cloud. Output.map just applies its function directly
// (real Output values are lazy expressions; here every "output" is already
// the resolved value the mock resource returned).
const recorded: {
  envVar: Array<[string, unknown]>;
  envVarProps: Array<[string, { value: unknown }]>;
  db: Array<[string, unknown]>;
  conn: Array<[string, unknown]>;
  warm: Array<[string, unknown]>;
  svc: Array<[string, unknown]>;
  deploy: Array<[string, unknown]>;
  pkg: Array<[unknown]>;
  serviceKey: Array<[string, unknown]>;
  creds: Array<[string, unknown]>;
  bucket: Array<[string, unknown]>;
  bucketKey: Array<[string, unknown]>;
  routingUrl: Array<[string, unknown]>;
  generated: Array<[string, unknown]>;
  pnMigrate: Array<[string, unknown]>;
  migration: Array<[string, unknown]>;
  adoptPolicy: Array<[string, boolean | undefined]>;
  renamePolicy: Array<[string, readonly FormerId[] | undefined]>;
  appAfter: Array<[unknown, readonly unknown[], readonly unknown[]]>;
} = {
  envVar: [],
  envVarProps: [],
  db: [],
  conn: [],
  warm: [],
  svc: [],
  deploy: [],
  pkg: [],
  serviceKey: [],
  creds: [],
  bucket: [],
  bucketKey: [],
  routingUrl: [],
  generated: [],
  pnMigrate: [],
  migration: [],
  adoptPolicy: [],
  renamePolicy: [],
  appAfter: [],
};

/** The local emulator's Connection has no pooler; a test sets this to false to lower against one like it. */
let connectionsHavePooler = true;
const handedOverConnections: Array<[string, unknown]> = [];

mock.module('alchemy/Output', () => ({
  ...RealOutput,
  map: (output: unknown, fn: (v: unknown) => unknown) => fn(output),
  // Mirrors `map` above: every "output" here is already the resolved value a
  // mock resource returned, so combining them is just collecting the array.
  all: (...outs: unknown[]) => outs,
  // Same collapse for `flatMap`, whose function returns an "output" that is
  // already a resolved value here. What flatMap is FOR — keeping a dependency
  // edge visible to Alchemy's planner while resolving to a value — cannot be
  // observed through these mocks at all; it is proven against the real Output
  // machinery in @internal/lowering's deployment-edge test.
  flatMap: (output: unknown, fn: (v: unknown) => unknown) => fn(output),
}));

// The postgres family (Database/Connection) and the compute family
// (App/Deployment/EnvironmentVariable) come from '@internal/prisma-provider', so the stubs live there. The returned
// attributes use the provider's field names (`databaseId`, `appId`,
// `appEndpointDomain`, `environmentVariableId`).
/** Records the adoption policy the resource declaration runs under, as Alchemy captures it at registration. */
const recordingAdoptPolicy = <A>(resource: string, result: Effect.Effect<A>) =>
  Effect.flatMap(Effect.serviceOption(AdoptPolicy), (policy) => {
    recorded.adoptPolicy.push([resource, Option.getOrUndefined(policy)]);
    return result;
  });

/** Records the former IDs the resource declaration runs under, as Alchemy captures them at registration. */
const recordingRenamePolicy = <A>(resource: string, result: Effect.Effect<A>) =>
  Effect.flatMap(Effect.serviceOption(RenamePolicy), (policy) => {
    recorded.renamePolicy.push([resource, Option.getOrUndefined(policy)]);
    return result;
  });

/** Every mocked resource records both policies under `<Kind> <id>`. */
const recordingPolicies = <A>(resource: string, result: Effect.Effect<A>) =>
  recordingRenamePolicy(resource, recordingAdoptPolicy(resource, result));

mock.module('@internal/prisma-provider', () => ({
  ...RealAlchemyPrisma,
  App: (id: string, props: unknown) => {
    recorded.svc.push([id, props]);
    return recordingPolicies(
      `App ${id}`,
      Effect.succeed({
        appId: `${id}#cloud-id`,
        name: id,
        appEndpointDomain: `https://${id}.example`,
      }),
    );
  },
  Deployment: (id: string, props: unknown) => {
    recorded.deploy.push([id, props]);
    return recordingRenamePolicy(
      `Deployment ${id}`,
      Effect.succeed({
        deploymentId: 'v1',
        appId: `deployment-app-of:${id}`,
        appEndpointDomain: `https://${id}.example`,
      }),
    );
  },
  EnvironmentVariable: (id: string, props: { key: string; value: unknown }) => {
    // The provider's prop is `Redacted`. Recorded UNWRAPPED so every row
    // assertion below can name the value it expects in plain text; the
    // wrapper itself is pinned by its own test, off `recorded.envVarProps`.
    recorded.envVarProps.push([id, props]);
    recorded.envVar.push([
      id,
      {
        ...props,
        value: Redacted.isRedacted(props.value) ? Redacted.value(props.value) : props.value,
      },
    ]);
    return recordingPolicies(
      `EnvironmentVariable ${id}`,
      Effect.succeed({ environmentVariableId: `${id}#cloud-id`, key: props.key }),
    );
  },
  Bucket: (id: string, props: unknown) => {
    recorded.bucket.push([id, props]);
    return recordingPolicies(
      `Bucket ${id}`,
      Effect.succeed({ bucketId: `${id}#cloud-id`, name: id }),
    );
  },
  BucketAccessKey: (id: string, props: unknown) => {
    recorded.bucketKey.push([id, props]);
    return recordingRenamePolicy(
      `BucketAccessKey ${id}`,
      Effect.succeed({
        bucketAccessKeyId: `${id}#cloud-id`,
        bucketId: (props as { bucket: string }).bucket,
        accessKeyId: 'AKIA-BUCKET-STUB',
        secretAccessKey: Redacted.make('bucket-secret-stub'),
        endpoint: 'https://t3.storage.dev',
        bucketName: 'user-bucket-stub',
      }),
    );
  },
  RoutingUrl: (id: string, props: { hostname: string }) => {
    recorded.routingUrl.push([id, props]);
    return Effect.succeed({
      routingUrlId: `${id}#cloud-id`,
      hostname: props.hostname,
      status: 'pending',
      firstUnmetCondition: 'ownershipVerified',
      setupUrl: `https://console.prisma.test/${id}`,
      records: [
        { type: 'TXT', name: `_prisma-verification.${props.hostname}`, value: 'token' },
        { type: 'CNAME', name: props.hostname, value: 'switchboard.cdg.prisma.build' },
      ],
    });
  },
  Database: (id: string, props: unknown) => {
    recorded.db.push([id, props]);
    return recordingPolicies(
      `Database ${id}`,
      Effect.succeed({ databaseId: `${id}#cloud-id`, databaseName: id }),
    );
  },
  Connection: (id: string, props: unknown) => {
    recorded.conn.push([id, props]);
    return recordingPolicies(
      `Connection ${id}`,
      Effect.succeed({
        connectionId: `${id}#cloud-id`,
        directConnectionString: Redacted.make(`postgres://${id}`),
        pooledConnectionString: connectionsHavePooler
          ? Redacted.make(`postgres://pooled.${id}`)
          : undefined,
      }),
    );
  },
}));

// Taken before the mock below replaces it, for the tests that pack a real artifact.
const realPackageComputeArtifact = RealPrismaAlchemy.packageComputeArtifact;

const realAppAfter = RealPrismaAlchemy.appAfter;
mock.module('@internal/lowering', () => ({
  ...RealPrismaAlchemy,
  providers: () => ({ stub: 'providers' }),
  // A real Alchemy Resource (needs the Stack service); stubbed so
  // application.provision's mint runs purely. The returned "value" is
  // derived from `id` (which itself carries the edge id), so distinct edges
  // are distinguishable in assertions.
  ServiceKey: (id: string, props: unknown) => {
    recorded.serviceKey.push([id, props]);
    return recordingRenamePolicy(`ServiceKey ${id}`, Effect.succeed({ value: `key-for-${id}` }));
  },
  appAfter: (...args: Parameters<typeof RealPrismaAlchemy.appAfter>) => {
    recorded.appAfter.push([args[0], args[1], args[2] ?? []]);
    return realAppAfter(...args);
  },
  packageComputeArtifact: (opts: { id: string }) => {
    recorded.pkg.push([opts]);
    return { path: `/tmp/${opts.id}.tar.gz`, sha256: `sha-${opts.id}` };
  },
}));

/** A fresh application handle for a test that calls a service's deploy hook by hand: one per lowering, as the extension gives it. */
const deployApplication = (): CloudApplication => ({
  projectId: 'shop-project#cloud-id',
  branchId: undefined,
  defaultBranchId: undefined,
  branchless: false,
});

/** The trigger members with their Redacted wrappers unwrapped, so assertions can name the plain values. Under the Output mocks every member is already a resolved Redacted value. */
const unwrapTriggers = (triggers: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(triggers).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );

// PgWarm is a real Alchemy Resource (needs the Stack service); stub it so the
// lowering's data flow runs purely. `reconcile` echoes the url, so the stub
// returns { url } — the same shape the lowering threads into outputs/migration.
mock.module('../pg-warm-resource.ts', () => ({
  ...RealPgWarm,
  PgWarm: (id: string, props: { url: unknown }) => {
    recorded.warm.push([id, props]);
    return recordingRenamePolicy(`PgWarm ${id}`, Effect.succeed({ url: props.url }));
  },
  PgWarmProvider: () => ({ stub: 'pg-warm-provider' }),
}));

// S3Credentials is a real Alchemy Resource (needs the Stack service); stub it
// so the credentials lowering's data flow runs purely. The real provider mints
// a random pair — fixed values here so assertions can name them.
mock.module('../s3-credentials-resource.ts', () => ({
  ...RealS3Credentials,
  S3Credentials: (id: string, props: unknown) => {
    recorded.creds.push([id, props]);
    return recordingRenamePolicy(
      `S3Credentials ${id}`,
      Effect.succeed({ accessKeyId: 'AKIA-STUB', secretAccessKey: 'secret-stub' }),
    );
  },
  S3CredentialsProvider: () => ({ stub: 's3-credentials-provider' }),
}));

// GeneratedParam is a real Alchemy Resource (needs the Stack service); stub it
// so the compute lowering's generated-leaf data flow runs purely. The value is
// derived from `id` so a per-leaf row is distinguishable in assertions.
mock.module('../generated-param-resource.ts', () => ({
  ...RealGeneratedParam,
  GeneratedParam: (id: string, props: unknown) => {
    recorded.generated.push([id, props]);
    return recordingRenamePolicy(
      `GeneratedParam ${id}`,
      Effect.succeed({ value: `generated-for-${id}` }),
    );
  },
  GeneratedParamProvider: () => ({ stub: 'generated-param-provider' }),
}));

// A real Alchemy Resource (needs the Stack service); stubbed so the lowering runs purely.
mock.module('../orm-migration-resource.ts', () => ({
  ...RealOrmMigration,
  OrmMigration: (id: string, props: unknown) => {
    recorded.pnMigrate.push([id, props]);
    return recordingRenamePolicy(`OrmMigration ${id}`, Effect.succeed({}));
  },
  OrmMigrationProvider: () => ({ stub: 'pn-migration-provider' }),
}));

// A real Alchemy Resource (needs the Stack service); stubbed so the lowering runs purely.
mock.module('../migrate-command-resource.ts', () => ({
  ...RealMigrateCommand,
  MigrateCommand: (id: string, props: unknown) => {
    recorded.migration.push([id, props]);
    return Effect.succeed({ migrated: id });
  },
  MigrateCommandProvider: () => ({ stub: 'migrate-command-provider' }),
  handOverConnection: (id: string, connection: unknown) => {
    handedOverConnections.push([id, connection]);
    return id;
  },
}));

// The emulators hook, with no daemons and no record: it only reports the key it gives each node.
const fake = scopedFakes();
const ensuredNodes: Array<{ address: string; kind: string }> = [];
mock.module('@internal/dev-emulators', () => ({
  ...RealDevEmulators,
  ensureDaemon: fake(RealDevEmulators.ensureDaemon, async () => ({ url: 'http://127.0.0.1' })),
}));
mock.module('@internal/local-target', () => ({
  ...RealLocalTarget,
  resolvePackageEntry: fake(RealLocalTarget.resolvePackageEntry, (specifier: string) => specifier),
  ensureAppInstances: fake(
    RealLocalTarget.ensureAppInstances,
    async (_scope: unknown, nodes: readonly { address: string; kind: string }[]) => {
      ensuredNodes.push(...nodes);
      return [];
    },
  ),
}));

const { prismaCloud } = await import('../exports/control.ts');
const { runDevEmulators } = await import('../local-target/emulators.ts');
const { secretVariable } = await import('./variable-values.ts');
const {
  compute,
  bucket,
  generatedParam,
  publicUrl,
  rawPostgres,
  rawPostgresContract,
  s3StoreService,
  serviceOrigin,
  variable,
} = await import('../exports/index.ts');
const { appRoot, dependency, Load, module, provisionNeed, resolve, string } = await import(
  '@internal/core'
);
const { rawPostgresNode } = await import('../raw-postgres.ts');
const { rawHttpContract } = await import('@internal/http');
const { composeApplicationTopology } = await import('@internal/lowering/builds');
const { lowering } = await import('@internal/core/deploy');
const { RPC_PEER_KEY } = await import('@internal/service-rpc');
const { STREAMS_API_KEY } = await import('../streams-keys.ts');
const { noRoutingUrlTakeoverCheck } = await import('../routing-url-takeover.ts');
const { dataContract, postgres } = await import('../exports/orm.ts');
const { default: widgetContractJson } = await import(
  './fixtures/widget-contract/emitted/contract.json'
);

// The node registry erases each descriptor's P/S to `unknown`, so every hook
// hands back Effect<unknown>. `A` is the caller's claim about what the hook
// under test returns — asserted here, checked by the descriptor's own
// `satisfies` at its definition.
const run = <A>(eff: Effect.Effect<unknown, unknown, unknown>): A =>
  Effect.runSync(eff as Effect.Effect<A>);
// For lowerings that cross an Effect.promise (the ORM config/ref reads).
const runAsync = <A>(eff: Effect.Effect<unknown, unknown, unknown>): Promise<A> =>
  Effect.runPromise(eff as Effect.Effect<A>);

// ——— The handoff shapes AS THE MOCKS ABOVE PRODUCE THEM.
//
// The real types describe the real world: `ComputeProvisioned.serviceId` is an
// `Output<string>` (a lazy reference that only resolves when Alchemy applies
// the stack), and `ComputeSerialized.environment` holds real
// `EnvironmentVariable` resources. The mocks at the top of this file collapse
// that laziness on purpose — `Output.map` applies its function directly, and
// each mock resource returns a plain object — so the hooks hand back resolved
// values here and nothing else.
//
// These mirror the real types with that collapse applied. Reusing the real
// types would re-assert `Output<string>` over a plain string, which is the
// exact type lie this slice removed from compute.ts.
//
// They are DERIVED from the real types rather than restated, so a renamed or
// retyped handoff field breaks here instead of leaving these asserting a shape
// that no longer exists. `run<A>` cannot catch that drift — it takes
// Effect<unknown>, so `A` is an unchecked caller assertion — which makes these
// definitions the only compile-time link back to the real types.
/** The mocks collapse Output<T> to T; nothing else about the real types changes. */
type Resolved<T> = T extends RealOutput.Output<infer U> ? U : T;
type Mirror<T> = { readonly [K in keyof T]: Resolved<T[K]> };
/** The mock EnvironmentVariable, standing in for the real resource. */
type MockedEnvironment = ReadonlyArray<{ environmentVariableId: string; key: string }>;

type MockedProvisioned = Mirror<ComputeProvisioned>;
type MockedSerialized = Omit<Mirror<ComputeSerialized>, 'environment'> & {
  readonly environment: MockedEnvironment;
};
type MockedS3StoreSerialized = Omit<Mirror<S3StoreSerialized>, 'environment'> & {
  readonly environment: MockedEnvironment;
};

/** Sets env vars for the duration of `fn`, restoring whatever was there before. */
async function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): Promise<T> {
  const previous = new Map(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// The container this extension's real `application.provision` (run through
// the real `lowering()`, not a stubbed ctx) reads, as the deploy passes it.
const lowerInputs = (projectId: string) => ({
  containers: new Map([
    [
      PRISMA_CLOUD_EXTENSION_ID,
      new PrismaCloudContainer(
        { appName: 'shop', environment: 'production' },
        projectId,
        undefined,
        'br_default',
      ),
    ],
  ]),
  preflightPayloads: new Map<string, string>(),
});

// Typed accessors over the kind-discriminated registry — a wrong kind here is
// a test bug, so they throw rather than silently widen.
type Descriptor = ReturnType<typeof prismaCloud>;
function applicationOf(descriptor: Descriptor) {
  if (descriptor.application === undefined) throw new Error('expected an application hook');
  return descriptor.application;
}
function resourceDescriptorOf(ext: Descriptor, type: string) {
  const descriptor = ext.nodes[type];
  if (descriptor === undefined || descriptor.kind !== 'resource')
    throw new Error(`expected a resource descriptor for "${type}"`);
  return descriptor;
}
function serviceDescriptorOf(ext: Descriptor, type: string) {
  const descriptor = ext.nodes[type];
  if (descriptor === undefined || descriptor.kind !== 'service')
    throw new Error(`expected a service descriptor for "${type}"`);
  return descriptor;
}
const configFor = (descriptor: Descriptor) => ({
  extensions: [descriptor],
  state: {
    extension: descriptor.id,
    create: () => {
      throw new Error('state.create() must not be called by lowering()');
    },
  },
});

describe("projectIdOf — narrowing ctx.application to this extension's own product", () => {
  test("accepts this extension's own application product", () => {
    expect(
      projectIdOf({
        projectId: 'shop-project-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      }),
    ).toBe('shop-project-id');
  });

  // ctx.application is `unknown`: core never reads the application hook's
  // product and cannot type it. Anything that isn't prisma-cloud's own product
  // — most importantly `undefined`, which is what core hands a node whose
  // extension declares no application hook — must fail here, naming the hook
  // that didn't run, rather than surfacing as `undefined` inside a deployed
  // service's env.
  test.each([
    ['undefined (the extension declared no application hook)', undefined],
    ['null', null],
    ['a non-object', 'shop-project-id'],
    ['an object without projectId', { branchId: 'b_1' }],
    ['an object whose projectId is not a string', { projectId: 42 }],
    ['an object missing branchId entirely', { projectId: 'shop-project-id' }],
    [
      'an object whose branchId is not a string or undefined',
      { projectId: 'shop-project-id', branchId: 42 },
    ],
    [
      'an object missing defaultBranchId entirely',
      { projectId: 'shop-project-id', branchId: undefined },
    ],
    [
      'an object whose defaultBranchId is not a string or undefined',
      { projectId: 'shop-project-id', branchId: undefined, defaultBranchId: 42 },
    ],
    [
      'an object missing branchless entirely',
      { projectId: 'shop-project-id', branchId: undefined, defaultBranchId: undefined },
    ],
    [
      'an object whose branchless is not a boolean',
      {
        projectId: 'shop-project-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: 'yes',
      },
    ],
  ])('throws, naming the hook that must run, on %s', (_label, value) => {
    expect(() => projectIdOf(value)).toThrow(/prisma-cloud: ctx\.application/);
    expect(() => projectIdOf(value)).toThrow(/application hook must run before any node lowers/);
  });
});

describe('prismaCloud().application.provision (once-per-lowering hook)', () => {
  test('production: references the resolved container project (no Project minted) and declares no environment variable', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const beforeEnv = recorded.envVar.length;
    const container = new PrismaCloudContainer(
      { appName: 'shop', environment: 'production' },
      'shop-project-id',
      undefined,
      'br_default',
    );

    const result = run<CloudApplication>(
      applicationOf(target).provision({
        graph: { edges: [] },
        container,
        opts: {},
      } as unknown as LowerContext),
    );

    expect(result).toEqual({
      projectId: 'shop-project-id',
      branchId: undefined,
      defaultBranchId: 'br_default',
      branchless: false,
    });
    expect(recorded.envVar.slice(beforeEnv)).toEqual([]);
  });

  test('named environment: references the branch, and declares no environment variable', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const beforeEnv = recorded.envVar.length;
    const container = new PrismaCloudContainer(
      { appName: 'shop', environment: 'staging' },
      'shop-project-id',
      'branch_1',
    );

    const result = run<CloudApplication>(
      applicationOf(target).provision({
        graph: { edges: [] },
        container,
        opts: {},
      } as unknown as LowerContext),
    );

    expect(result).toEqual({
      projectId: 'shop-project-id',
      branchId: 'branch_1',
      defaultBranchId: undefined,
      branchless: false,
    });
    expect(recorded.envVar.slice(beforeEnv)).toEqual([]);
  });

  test('fails with the container-missing error when the CLI parent never resolved one', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });

    expect(() =>
      run<CloudApplication>(
        applicationOf(target).provision({
          graph: { edges: [] },
          container: undefined,
          opts: {},
        } as unknown as LowerContext),
      ),
    ).toThrow(/the Prisma Cloud container was not resolved/);
  });
});

describe("prismaCloud().nodes['raw-postgres'] — the resource descriptor", () => {
  test("creates a Database + Connection in the application's project; url unwraps the Redacted connection string", async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    // ctx.id is the module provision id — one Database per provisioned resource.
    const ctx = {
      id: 'shop.data',
      address: 'shop.data',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: 'br_default',
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;

    const result = run<LoweredResult>(resourceDescriptorOf(target, 'raw-postgres')(ctx));

    expect(result.outputs).toEqual({ url: 'postgres://shop.data.connection' });
    // The entity carries NO `url`: a connection string is not a public
    // endpoint. The outputs above still carry one — same key, opposite
    // meaning, which is exactly why only the descriptor can decide.
    expect(result.entities).toEqual([{ kind: 'postgres-database', id: 'shop.data#cloud-id' }]);
    expect(recorded.db).toEqual([
      [
        'shop.data',
        {
          project: 'shop-project#cloud-id',
          region: 'inherit',
          branchId: 'br_default',
          logicalId: 'shop.data',
        },
      ],
    ]);
    expect(recorded.conn).toEqual([
      [
        'shop.data.connection',
        {
          database: { databaseId: 'shop.data#cloud-id', databaseName: 'shop.data' },
          name: 'shop.data',
        },
      ],
    ]);
  });

  test('named environment: Database is created with branchId', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.data2',
      address: 'shop.data2',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: 'branch_1',
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const before = recorded.db.length;

    run<Outputs>(resourceDescriptorOf(target, 'raw-postgres')(ctx));

    // A named environment attaches the branch at create, which the provider only
    // permits WITHOUT an explicit display name — so `name` is absent here.
    expect(recorded.db.slice(before)).toEqual([
      [
        'shop.data2',
        {
          project: 'shop-project#cloud-id',
          region: 'inherit',
          branchId: 'branch_1',
          logicalId: 'shop.data2',
        },
      ],
    ]);
  });

  test('deploy: fails loudly when the application carries NEITHER branch id — never creates an unassigned database', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.data3',
      address: 'shop.data3',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const before = recorded.db.length;

    expect(() => run<Outputs>(resourceDescriptorOf(target, 'raw-postgres')(ctx))).toThrow(
      /cannot attach database "shop.data3" to a Branch/,
    );
    expect(recorded.db.slice(before)).toEqual([]);
  });

  test('local dev: a branchless container — the Database is named by its address, no attachment', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.data4',
      address: 'shop.data4',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'local',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: true,
      },
      opts: {},
    } as unknown as LowerContext;
    const before = recorded.db.length;

    run<Outputs>(resourceDescriptorOf(target, 'raw-postgres')(ctx));

    expect(recorded.db.slice(before)).toEqual([
      ['shop.data4', { project: 'local', name: 'shop.data4', region: 'inherit' }],
    ]);
  });

  test('refuses a migrate command that resolved to blank text', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.data5',
      address: 'shop.data5',
      graph: { root: { id: 'shop' } },
      node: { kind: 'resource', props: { migrate: '  ' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: 'br_default',
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;

    expect(() => run<Outputs>(resourceDescriptorOf(target, 'raw-postgres')(ctx))).toThrow(
      /shop\.data5: its migrate command resolved to blank text/,
    );
  });
});

describe("prismaCloud().nodes['postgres'] — the resource descriptor", () => {
  const widgetConfig = path.join(
    import.meta.dir,
    'fixtures',
    'widget-contract',
    'source',
    'prisma.config.ts',
  );

  test('production: the Database attaches the default Branch; the migration persists compact contract attestation on its warmed url', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = postgres({
      targetRef: '@contract',
      name: 'pndata',
      contract: dataContract(widgetContractJson),
      config: widgetConfig,
    });
    const ctx = {
      id: 'shop.pndata',
      address: 'shop.pndata',
      node,
      graph: { root: { id: 'shop' }, edges: [], nodes: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: 'br_default',
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const before = { db: recorded.db.length, migrate: recorded.pnMigrate.length };

    const result = await runAsync<LoweredResult>(resourceDescriptorOf(target, 'postgres')(ctx));

    expect(recorded.db.slice(before.db)).toEqual([
      [
        'shop.pndata',
        {
          project: 'shop-project#cloud-id',
          region: 'inherit',
          branchId: 'br_default',
          logicalId: 'shop.pndata',
        },
      ],
    ]);
    const [migrateId, migrateProps] = recorded.pnMigrate[before.migrate] ?? ['', {}];
    const persisted = migrateProps as Record<string, unknown>;
    expect(migrateId).toBe('shop.pndata.migration');
    expect(persisted['url']).toBe('postgres://shop.pndata.connection');
    expect(persisted['currentContractHash']).toBe(widgetContractJson.storage.storageHash);
    expect(persisted['address']).toBe('shop.pndata');
    expect(persisted['targetRef']).toBe('@contract');
    expect(path.normalize(persisted['migrationsDir'] as string)).toBe(
      path.join(path.dirname(widgetConfig), 'migrations'),
    );
    expect(persisted['configPath']).toBe(widgetConfig);
    expect('contractJson' in persisted).toBe(false);
    expect(result.entities).toEqual([{ kind: 'postgres-database', id: 'shop.pndata#cloud-id' }]);
  });

  test('a contract larger than 100 KB does not enlarge newly persisted migration props', async () => {
    const oversizedProof = 'x'.repeat(110_001);
    expect(oversizedProof.length).toBeGreaterThan(100_000);
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const lower = async (contractJson: unknown) => {
      const node = postgres({
        targetRef: '@contract',
        name: 'oversized',
        contract: dataContract(contractJson),
        config: widgetConfig,
      });
      const ctx = {
        id: 'shop.oversized',
        address: 'shop.oversized',
        node,
        graph: { root: { id: 'shop' }, edges: [], nodes: [] },
        application: {
          projectId: 'shop-project#cloud-id',
          branchId: undefined,
          defaultBranchId: 'br_default',
          branchless: false,
        },
        opts: {},
      } as unknown as LowerContext;
      const before = recorded.pnMigrate.length;
      await runAsync<LoweredResult>(resourceDescriptorOf(target, 'postgres')(ctx));
      return recorded.pnMigrate[before]?.[1];
    };

    const compact = await lower(widgetContractJson);
    const oversized = await lower({ ...widgetContractJson, oversizedProof });
    const compactJson = JSON.stringify(compact);
    const oversizedJson = JSON.stringify(oversized);

    expect(oversizedJson).toBe(compactJson);
    expect(oversizedJson).not.toContain(oversizedProof);
    expect('contractJson' in ((oversized ?? {}) as Record<string, unknown>)).toBe(false);
  });
});

describe("prismaCloud().nodes['postgres'] — a targetRef resolved at deploy", () => {
  const widgetConfig = path.join(
    import.meta.dir,
    'fixtures',
    'widget-contract',
    'source',
    'prisma.config.ts',
  );
  const lowerFor = (targetRefOf: (environment: string) => string) => {
    const root = module('shop', ({ environment, provision }) => {
      provision(
        postgres({
          name: 'pndata',
          contract: dataContract(widgetContractJson),
          config: widgetConfig,
          targetRef: resolve([environment.name], ([name]) => targetRefOf(String(name))),
        }),
      );
      return {};
    });
    const graph = Load(root, { id: 'shop', environment: { name: 'production' } });
    const ctx = {
      id: 'shop.pndata',
      address: 'shop.pndata',
      node: graph.nodes.find((n) => n.id === 'shop.pndata')?.node,
      graph,
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: 'br_default',
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    return runAsync<LoweredResult>(
      resourceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'postgres')(ctx),
    );
  };

  test('a targetRef computed from the environment name reaches the migration as the resolved name', async () => {
    const before = recorded.pnMigrate.length;

    await lowerFor((name) => (name === 'dev' ? '@contract' : name));

    const props = recorded.pnMigrate[before]?.[1] as Record<string, unknown> | undefined;
    expect(props?.['targetRef']).toBe('production');
  });

  test('a targetRef that resolves to @empty fails the deploy, naming the database', async () => {
    await expect(lowerFor(() => '@empty')).rejects.toThrow('shop.pndata: targetRef "@empty"');
  });
});

describe("prismaCloud().nodes['credentials'] — the resource descriptor", () => {
  test('reports NO entities — a minted keypair is secret material, and an entity is built to be printed', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.creds',
      address: 'shop.creds',
      graph: { root: { id: 'shop' } },
      opts: {},
    } as unknown as LowerContext;

    const result = run<LoweredResult>(resourceDescriptorOf(target, 'credentials')(ctx));

    // The pair reaches consumers through the OUTPUTS — that is what they are for.
    expect(result.outputs).toEqual({
      accessKeyId: 'AKIA-STUB',
      secretAccessKey: 'secret-stub',
    });
    // It must never reach an entity. Entities get rendered to a terminal
    // and are the one channel with nothing publishable to say here.
    expect(result.entities).toEqual([]);
  });
});

describe("prismaCloud().nodes['s3'] — the real-bucket resource descriptor", () => {
  test('creates a Bucket + BucketAccessKey; outputs carry the four S3Config names; entity carries the bucket id', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.files',
      address: 'shop.files',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const before = { bucket: recorded.bucket.length, bucketKey: recorded.bucketKey.length };

    const result = run<LoweredResult>(resourceDescriptorOf(target, 's3')(ctx));

    // The four S3Config outputs consumers' s3() slots resolve by name.
    expect(result.outputs).toEqual({
      url: 'https://t3.storage.dev',
      bucket: 'user-bucket-stub',
      accessKeyId: 'AKIA-BUCKET-STUB',
      secretAccessKey: 'bucket-secret-stub',
    });
    // Entity carries the bucket id so the deploy tree can show it.
    // No credentials on the entity: secret material must never reach an entity.
    expect(result.entities).toEqual([{ kind: 'bucket', id: 'shop.files#cloud-id' }]);
    expect(recorded.bucket.slice(before.bucket)).toEqual([
      [
        'shop.files',
        { project: 'shop-project#cloud-id', name: 'shop.files', logicalId: 'shop.files' },
      ],
    ]);
    expect(recorded.bucketKey.slice(before.bucketKey)).toEqual([
      [
        'shop.files.accesskey',
        { bucket: 'shop.files#cloud-id', name: 'shop.files', role: 'read_write' },
      ],
    ]);
  });

  test('named environment: Bucket is created with branchId', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.assets',
      address: 'shop.assets',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: 'branch_1',
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const before = recorded.bucket.length;

    run<LoweredResult>(resourceDescriptorOf(target, 's3')(ctx));

    expect(recorded.bucket.slice(before)).toEqual([
      [
        'shop.assets',
        {
          project: 'shop-project#cloud-id',
          name: 'shop.assets',
          branchId: 'branch_1',
          logicalId: 'shop.assets',
        },
      ],
    ]);
  });
});

describe("prismaCloud().nodes['compute'] — the service descriptor", () => {
  test("provision creates a ComputeService inside the application's project", async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.auth',
      address: 'shop.auth',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;

    const result = run<MockedProvisioned>(serviceDescriptorOf(target, 'compute').provision(ctx));

    expect(result).toEqual({
      serviceId: 'shop.auth#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://shop.auth.example',
    });
    expect(recorded.svc).toEqual([
      [
        'shop.auth',
        { project: 'shop-project#cloud-id', displayName: 'shop.auth', logicalId: 'shop.auth' },
      ],
    ]);
  });

  test('named environment: provision creates a ComputeService with branchId', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.auth2',
      address: 'shop.auth2',
      graph: { root: { id: 'shop' } },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: 'branch_1',
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const before = recorded.svc.length;

    run<MockedProvisioned>(serviceDescriptorOf(target, 'compute').provision(ctx));

    expect(recorded.svc.slice(before)).toEqual([
      [
        'shop.auth2',
        {
          project: 'shop-project#cloud-id',
          displayName: 'shop.auth2',
          branchId: 'branch_1',
          logicalId: 'shop.auth2',
        },
      ],
    ]);
  });

  test('serialize writes one env var per Config leaf, keyed by configKey(address, decl)', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'test-service',
      deps: {
        db: rawPostgres(),
      },
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const ctx = {
      address: 'shop.auth',
      node,
      graph: { root: { id: 'shop' }, inputBindings: [], edges: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'auth-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://auth-svc.example',
    };
    const config = { service: { port: 3000 }, inputs: { db: { url: 'postgres://real-db' } } };

    const result = run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, config),
    );

    expect(recorded.envVar.slice(-3)).toEqual([
      [
        'shop.auth.env.COMPOSER_SHOP_AUTH_DB_URL',
        {
          project: 'shop-project#cloud-id',
          key: 'COMPOSER_SHOP_AUTH_DB_URL',
          value: 'postgres://real-db',
          class: 'production',
        },
      ],
      // The concrete numeric leaf is encoded typed→string ("3000", not 3000):
      // the ConfigVariable value field is string-typed, and deserialize reads
      // it back to a number (round-tripped in pack.test.ts).
      [
        'shop.auth.env.COMPOSER_SHOP_AUTH_PORT',
        {
          project: 'shop-project#cloud-id',
          key: 'COMPOSER_SHOP_AUTH_PORT',
          value: '3000',
          class: 'production',
        },
      ],
      // The framework-resolved origin row — one per compute service,
      // unconditional, the provisioned service's own endpoint domain.
      [
        'shop.auth.env.COMPOSER_SHOP_AUTH_ORIGIN',
        {
          project: 'shop-project#cloud-id',
          key: 'COMPOSER_SHOP_AUTH_ORIGIN',
          value: '"https://auth-svc.example"',
          class: 'production',
        },
      ],
    ]);
    expect(result.environment).toEqual([
      {
        environmentVariableId: 'shop.auth.env.COMPOSER_SHOP_AUTH_DB_URL#cloud-id',
        key: 'COMPOSER_SHOP_AUTH_DB_URL',
      },
      {
        environmentVariableId: 'shop.auth.env.COMPOSER_SHOP_AUTH_PORT#cloud-id',
        key: 'COMPOSER_SHOP_AUTH_PORT',
      },
      {
        environmentVariableId: 'shop.auth.env.COMPOSER_SHOP_AUTH_ORIGIN#cloud-id',
        key: 'COMPOSER_SHOP_AUTH_ORIGIN',
      },
    ]);
    expect(unwrapTriggers(result.triggers)).toEqual({
      COMPOSER_SHOP_AUTH_DB_URL: 'postgres://real-db',
      COMPOSER_SHOP_AUTH_PORT: '3000',
      COMPOSER_SHOP_AUTH_ORIGIN: '"https://auth-svc.example"',
    });
    expect(result.platformVariables).toEqual([]);
    // serialize also surfaces the resolved listen port for deploy() — the
    // Deployment must route to whatever the app binds, not a constant.
    expect(result.port).toBe(3000);
  });

  test('every env-var value reaches the platform as a Redacted value, never a bare string', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'test-service',
      deps: {
        db: rawPostgres(),
      },
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const ctx = {
      address: 'shop.auth',
      node,
      graph: { root: { id: 'shop' }, inputBindings: [], edges: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'auth-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://auth-svc.example',
    };
    const before = recorded.envVarProps.length;

    run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, {
        service: { port: 3000 },
        inputs: { db: { url: 'postgres://real-db' } },
      }),
    );

    const written = recorded.envVarProps.slice(before);
    expect(written.length).toBeGreaterThan(0);
    // A bare string here would put the value in Alchemy's state file in
    // plain text — the wrapper is what keeps it out.
    expect(written.every(([, props]) => Redacted.isRedacted(props.value))).toBe(true);
  });

  test('an optional connection param with no provisioned value writes NO env-var row; a provided one still does', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    // A dependency shaped like rpc()'s post-slice-1 connection: a required
    // url plus an optional serviceKey the deploy has not provisioned yet.
    const authDep = dependency({
      type: 'rpc',
      connection: {
        params: { url: string(), serviceKey: string({ optional: true }) },
        hydrate: (v) => v,
      },
    });
    const node = compute({
      name: 'test-service',
      deps: { auth: authDep },
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const ctx = {
      address: 'shop.consumer',
      node,
      graph: { root: { id: 'shop' }, inputBindings: [], edges: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'consumer-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://consumer-svc.example',
    };
    // buildConfig resolves url from the wired provider; serviceKey has no value yet.
    const config = {
      service: { port: 3000 },
      inputs: { auth: { url: 'http://auth.internal', serviceKey: undefined } },
    };
    const before = recorded.envVar.length;

    run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, config),
    );

    const writes = recorded.envVar.slice(before).map(([, props]) => props);
    // The provided url still writes its row...
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_CONSUMER_AUTH_URL',
      value: 'http://auth.internal',
      class: 'production',
    });
    // ...but the unprovisioned serviceKey writes none — no "value: Required" at deploy.
    const writtenKeys = writes.map((p) => (p as { key: string }).key);
    expect(writtenKeys).not.toContain('COMPOSER_SHOP_CONSUMER_AUTH_SERVICEKEY');
  });

  test("a service's input is one artifact row that names its secrets and holds none of their values, and no variable", async () => {
    await withEnv(
      // The real secret value is present in the deploy shell, proving it still
      // cannot reach the serialized row.
      { STRIPE_SECRET_KEY: 'sk_live_should_not_leak' },
      () => {
        const target = prismaCloud({ workspaceId: 'ws_1' });
        const node = compute({
          name: 'ingest',
          deps: {},
          input: type({ stripeEnabled: 'boolean', stripeKey: secretString() }),
          build: {
            extension: '@prisma/composer/node',
            type: 'node',
            module: 'file:///test/service.ts',
            entry: 'server.js',
          },
        });
        // The provision call bound the input — it rides on graph.inputBindings.
        const graph = {
          root: { id: 'shop' },
          inputBindings: [
            {
              serviceAddress: 'shop.ingest',
              binding: { stripeEnabled: true, stripeKey: secretVariable('STRIPE_SECRET_KEY') },
            },
          ],
          edges: [],
        };
        const ctx = {
          address: 'shop.ingest',
          node,
          graph,
          application: {
            projectId: 'shop-project#cloud-id',
            branchId: undefined,
            defaultBranchId: undefined,
            branchless: false,
          },
          opts: {},
        } as unknown as LowerContext;
        const provisioned = {
          projectId: 'shop-project#cloud-id',
          endpointDomain: 'https://svc.example',
        };
        const config = { service: { port: 3000 }, inputs: {} };
        const before = recorded.envVar.length;

        const result = run<MockedSerialized>(
          serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, config),
        );

        const writes = recorded.envVar.slice(before).map(([, props]) => props);
        expect(writes.map((props) => (props as { key: string }).key)).not.toContain(
          'COMPOSER_SHOP_INGEST_INPUT',
        );
        expect(unwrapTriggers(result.triggers)).not.toHaveProperty('COMPOSER_SHOP_INGEST_INPUT');
        // The platform variable the document names joins the triggers by its
        // rotation timestamp.
        expect(result.platformVariables).toEqual(['STRIPE_SECRET_KEY']);
        // No serialized EnvironmentVariable output carries the secret's value.
        expect(JSON.stringify(writes)).not.toContain('sk_live');
        expect(JSON.stringify(unwrapTriggers(result.triggers))).not.toContain('sk_live');
        // One self-describing document, which package writes into the artifact
        // and deploy() puts on the report entity; the secret leaf is a $platform
        // marker naming the platform variable, never a value.
        expect(result.input).toEqual({
          key: 'COMPOSER_SHOP_INGEST_INPUT',
          value:
            '{"stripeEnabled":true,"stripeKey":{"$platform":{"name":"STRIPE_SECRET_KEY","secret":true}}}',
          absent: [],
          generated: [],
          markers: [{ name: 'STRIPE_SECRET_KEY', path: 'stripeKey', secret: true, inArray: false }],
        });
      },
    );
  });

  test('serialize provisions a GeneratedParam resource + an env row per generated leaf (ADR-0041)', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'ingest',
      deps: {},
      input: type({ secret: secretString() }),
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const graph = {
      root: { id: 'shop' },
      inputBindings: [
        { serviceAddress: 'shop.ingest', binding: { secret: generatedParam({ bytes: 48 }) } },
      ],
      edges: [],
    };
    const ctx = {
      address: 'shop.ingest',
      node,
      graph,
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://svc.example',
    };
    const config = { service: { port: 3000 }, inputs: {} };
    const beforeGen = recorded.generated.length;
    const beforeEnv = recorded.envVar.length;

    const result = run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, config),
    );

    // The GeneratedParam resource: id stable per service+leaf, bytes threaded.
    expect(recorded.generated.slice(beforeGen)).toEqual([
      ['shop.ingest.generated.secret', { bytes: 48 }],
    ]);
    // The env row carries the resource's value under the framework var the
    // document's $generated pointer names.
    const writes = recorded.envVar.slice(beforeEnv).map(([, props]) => props);
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_INGEST_SECRET_GENERATED',
      value: 'generated-for-shop.ingest.generated.secret',
      class: 'production',
    });
    // The input document is a $generated pointer, never a value; the leaf also
    // rides the serialize → deploy handoff.
    expect(result.input?.value).toBe(
      '{"secret":{"$generated":"COMPOSER_SHOP_INGEST_SECRET_GENERATED","redacted":true}}',
    );
    expect(result.input?.generated).toEqual([
      {
        varName: 'COMPOSER_SHOP_INGEST_SECRET_GENERATED',
        bytes: 48,
        redacted: true,
        path: 'secret',
      },
    ]);
    // The generated row's trigger member carries the mint-once-stable value
    // (Redacted): it holds still across redeploys and moves exactly when
    // the value is re-generated. It is NOT joined by a platform `updatedAt`
    // either — Composer rewrites this row every deploy, so that timestamp
    // would move every deploy and the fingerprint would never settle.
    expect(unwrapTriggers(result.triggers)['COMPOSER_SHOP_INGEST_SECRET_GENERATED']).toBe(
      'generated-for-shop.ingest.generated.secret',
    );
    expect(result.platformVariables).toEqual([]);
  });

  test("serialize writes a serviceOrigin() leaf as the target's endpoint domain", async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'login',
      deps: {},
      input: type({ baseUrl: field(type('string')) }),
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const graph = {
      root: { id: 'shop' },
      inputBindings: [
        { serviceAddress: 'shop.login', binding: { baseUrl: serviceOrigin('shop.web') } },
      ],
      edges: [],
    };
    const ctx = {
      address: 'shop.login',
      node,
      graph,
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: 'br_preview',
        defaultBranchId: 'br_main',
        branchless: false,
      },
      services: new Map([
        [
          'shop.login',
          { projectId: 'shop-project#cloud-id', endpointDomain: 'https://login.example' },
        ],
        [
          'shop.web',
          { projectId: 'shop-project#cloud-id', endpointDomain: 'https://web-preview.example' },
        ],
      ]),
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://login.example',
    };
    const beforeGen = recorded.generated.length;
    const beforeEnv = recorded.envVar.length;

    const result = run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, {
        service: { port: 3000 },
        inputs: {},
      }),
    );

    expect(recorded.generated.slice(beforeGen)).toEqual([]);
    expect(recorded.envVar.slice(beforeEnv).map(([, props]) => props)).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_LOGIN_BASEURL_GENERATED',
      value: 'https://web-preview.example',
      class: 'preview',
      branchId: 'br_preview',
    });
    expect(result.input?.value).toBe(
      '{"baseUrl":{"$generated":"COMPOSER_SHOP_LOGIN_BASEURL_GENERATED","redacted":false}}',
    );
    expect(unwrapTriggers(result.triggers)['COMPOSER_SHOP_LOGIN_BASEURL_GENERATED']).toBe(
      'https://web-preview.example',
    );
  });

  test('serialize fails loudly for serviceOrigin() naming no compute service', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'login',
      deps: {},
      input: type({ baseUrl: field(type('string')) }),
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const ctx = {
      address: 'shop.login',
      node,
      graph: {
        root: { id: 'shop' },
        inputBindings: [
          { serviceAddress: 'shop.login', binding: { baseUrl: serviceOrigin('shop.wbe') } },
        ],
        edges: [],
      },
      application: {
        projectId: 'p#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      services: new Map<string, unknown>([
        ['shop.web', { projectId: 'p#cloud-id', endpointDomain: 'https://w' }],
        ['shop.wbe', { notCompute: true }],
      ]),
      opts: {},
    } as unknown as LowerContext;
    expect(() =>
      run(
        serviceDescriptorOf(target, 'compute').serialize(
          ctx,
          { projectId: 'p#cloud-id', endpointDomain: 'https://l' },
          { service: { port: 3000 }, inputs: {} },
        ),
      ),
    ).toThrow(
      'service "shop.login" binds serviceOrigin("shop.wbe"), but no compute service has that address — known services: shop.web.',
    );
  });

  test('a literal-bound reserved param still serializes as a plain JSON-encoded value row (unchanged)', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'web',
      deps: {},
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const graph = { root: { id: 'shop' }, inputBindings: [], params: [], edges: [] };
    const ctx = {
      address: 'shop.web',
      node,
      graph,
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://svc.example',
    };
    const config = {
      service: { port: 4100 },
      inputs: {},
    };
    const before = recorded.envVar.length;

    run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, config),
    );

    const writes = recorded.envVar.slice(before).map(([, props]) => props);
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_WEB_PORT',
      value: '4100',
      class: 'production',
    });
  });

  test('named environment: serialize writes env vars with class "preview" and branchId', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'test-service',
      deps: {},
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const ctx = {
      address: 'shop.auth3',
      node,
      graph: { root: { id: 'shop' }, inputBindings: [], edges: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: 'branch_1',
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://svc.example',
    };
    const config = { service: { port: 3000 }, inputs: {} };
    const before = recorded.envVar.length;

    run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, config),
    );

    expect(recorded.envVar.slice(before)).toEqual([
      [
        'shop.auth3.env.COMPOSER_SHOP_AUTH3_PORT',
        {
          project: 'shop-project#cloud-id',
          key: 'COMPOSER_SHOP_AUTH3_PORT',
          value: '3000',
          class: 'preview',
          branchId: 'branch_1',
        },
      ],
      [
        'shop.auth3.env.COMPOSER_SHOP_AUTH3_ORIGIN',
        {
          project: 'shop-project#cloud-id',
          key: 'COMPOSER_SHOP_AUTH3_ORIGIN',
          value: '"https://svc.example"',
          class: 'preview',
          branchId: 'branch_1',
        },
      ],
    ]);
  });

  test('serialize surfaces a non-default port so deploy routes to it', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'test-service',
      deps: {},
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const ctx = {
      address: 'shop.auth',
      node,
      graph: { root: { id: 'shop' }, inputBindings: [], edges: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://svc.example',
    };
    // A port other than the pack default: serialize must carry 8080 through,
    // not silently normalize it back to 3000.
    const config = { service: { port: 8080 }, inputs: {} };

    const result = run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, config),
    );

    expect(result.port).toBe(8080);
  });

  /** A compute node's lowering context and its real `serialize` product, for the package tests. */
  const serializedFor = (node: unknown, address: string) => {
    const ctx = {
      id: address,
      address,
      node,
      graph: { root: { id: 'shop' }, inputBindings: [], edges: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const serialized = run<MockedSerialized>(
      serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute').serialize(
        ctx,
        { projectId: 'shop-project#cloud-id', endpointDomain: 'https://svc.example' },
        { service: { port: 3000 }, inputs: {} },
      ),
    );
    return { ctx, serialized };
  };

  test("package delegates to prisma-alchemy's deterministic artifact packager", () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'auth',
      deps: {},
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const { ctx, serialized } = serializedFor(node, 'shop.auth');
    recorded.pkg.length = 0;

    const result = run(
      serviceDescriptorOf(target, 'compute').package(
        ctx,
        {
          assembled: { dir: 'modules/auth/dist/bundle', entry: 'server.js' },
          address: 'shop.auth',
        },
        serialized,
      ),
    );

    expect(recorded.pkg).toEqual([
      [
        {
          id: 'shop.auth',
          bundleDir: 'modules/auth/dist/bundle',
          appEntry: 'server.js',
          address: 'shop.auth',
        },
      ],
    ]);
    expect(result).toEqual({ path: '/tmp/shop.auth.tar.gz', sha256: 'sha-shop.auth' });
  });

  test('package passes listens: false for a compute service declared with listens: false', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'clock',
      deps: {},
      listens: false,
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    // A copy, as a node built by another bundle of this package reaches the descriptor.
    const { ctx, serialized } = serializedFor({ ...node }, 'shop.clock');
    recorded.pkg.length = 0;

    run(
      serviceDescriptorOf(target, 'compute').package(
        ctx,
        { assembled: { dir: 'dist/bundle', entry: 'server.js' }, address: 'shop.clock' },
        serialized,
      ),
    );

    expect(recorded.pkg).toEqual([
      [
        {
          id: 'shop.clock',
          bundleDir: 'dist/bundle',
          appEntry: 'server.js',
          address: 'shop.clock',
          listens: false,
        },
      ],
    ]);
  });

  test("deploy declares serialize's triggers (plus pointer timestamps) and rides the app ordering edge — PRO-211", () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.auth',
      address: 'shop.auth',
      graph: { root: { id: 'shop' }, nodes: [], edges: [] },
      application: deployApplication(),
      lowered: new Map(),
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'auth-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://auth-svc.example',
    };
    const artifact = { path: '/tmp/auth.tar.gz', sha256: 'sha-auth' };
    const serialized = {
      environment: [
        {
          environmentVariableId: 'COMPOSER_AUTH_DB_URL-var#cloud-id',
          key: 'COMPOSER_AUTH_DB_URL',
        },
      ],
      triggers: { COMPOSER_AUTH_DB_URL: Redacted.make('postgres://real-db') },
      // The input document points at an operator-owned platform variable; its
      // preflight `updatedAt` must join the triggers under `<name>:updatedAt`.
      platformVariables: ['STRIPE_SECRET_KEY'],
      // A non-default port from serialize must reach the Deployment verbatim.
      port: 8080,
    };

    const result = run<LoweredResult>(
      serviceDescriptorOf(target, 'compute').deploy(ctx, provisioned, artifact, serialized),
    );

    // The mocked `Output.all`/`Output.map` collapse to "apply the function to
    // the collected values", so the recorded `app` is the resolved id — what
    // the real Output resolves to as well. What the assertion pins is that
    // `app` is built FROM the env rows' ids, which is the dependency Alchemy
    // schedules the writes on, and that the triggers reach the Deployment
    // with the pointer timestamp folded in ('?' — no preflight ran here).
    expect(recorded.deploy).toEqual([
      [
        'shop.auth.deployment',
        {
          app: 'auth-svc#cloud-id',
          artifactPath: '/tmp/auth.tar.gz',
          artifactContentType: 'application/gzip',
          portMapping: { http: 8080 },
          triggers: {
            COMPOSER_AUTH_DB_URL: serialized.triggers['COMPOSER_AUTH_DB_URL'],
            'STRIPE_SECRET_KEY:updatedAt': '?',
          },
          start: true,
          promote: true,
        },
      ],
    ]);
    expect(result.outputs).toEqual({
      url: 'https://auth-svc.example',
      projectId: 'shop-project#cloud-id',
      serviceId: 'deployment-app-of:shop.auth.deployment',
    });
    // compute publishes its URL deliberately — a Compute service's deployed
    // endpoint IS public, and this descriptor is the only party that knows it.
    expect(result.entities).toEqual([
      {
        kind: 'compute-service',
        id: 'auth-svc#cloud-id',
        url: 'https://auth-svc.example',
      },
    ]);
  });

  test("deploy puts the input document and its absent keys on the report entity's details (ADR-0042)", () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.auth',
      address: 'shop.auth',
      graph: { root: { id: 'shop' }, nodes: [], edges: [] },
      application: deployApplication(),
      lowered: new Map(),
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'auth-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://auth-svc.example',
    };
    const artifact = { path: '/tmp/auth.tar.gz', sha256: 'sha-auth' };
    const serialized = {
      environment: [],
      triggers: {},
      platformVariables: [],
      port: 3000,
      input: {
        key: 'COMPOSER_AUTH_INPUT',
        value: '{"stripeKey":{"$platform":{"name":"STRIPE_SECRET_KEY","secret":true}}}',
        absent: ['greeting → ENV_GREETING', 'region → ENV_REGION'],
      },
    };

    const result = run<LoweredResult>(
      serviceDescriptorOf(target, 'compute').deploy(ctx, provisioned, artifact, serialized),
    );

    expect(result.entities).toEqual([
      {
        kind: 'compute-service',
        id: 'auth-svc#cloud-id',
        url: 'https://auth-svc.example',
        details: {
          input: '{"stripeKey":$platform STRIPE_SECRET_KEY}',
          absent: 'greeting → ENV_GREETING\nregion → ENV_REGION',
        },
      },
    ]);
  });

  test("the deploy report shows a typed platform variable's type in brackets", () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.mailer',
      address: 'shop.mailer',
      graph: { root: { id: 'shop' }, nodes: [], edges: [] },
      application: deployApplication(),
      lowered: new Map(),
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'mailer-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://mailer-svc.example',
    };
    const artifact = { path: '/tmp/mailer.tar.gz', sha256: 'sha-mailer' };
    const serialized = {
      environment: [],
      triggers: {},
      platformVariables: [],
      port: 3000,
      input: {
        key: 'COMPOSER_SHOP_MAILER_INPUT',
        value: JSON.stringify({
          port: { $platform: { name: 'SMTP_PORT', schema: { type: 'number' } } },
          from: { $platform: { name: 'EMAIL_FROM' } },
        }),
        absent: [],
      },
    };

    const result = run<LoweredResult>(
      serviceDescriptorOf(target, 'compute').deploy(ctx, provisioned, artifact, serialized),
    );

    expect(result.entities).toEqual([
      {
        kind: 'compute-service',
        id: 'mailer-svc#cloud-id',
        url: 'https://mailer-svc.example',
        details: { input: '{"port":$platform SMTP_PORT (number),"from":$platform EMAIL_FROM}' },
      },
    ]);
  });

  test('deploy omits the absent detail when no key is absent (the common case) — no spurious blank report line (ADR-0042)', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.auth',
      address: 'shop.auth',
      graph: { root: { id: 'shop' }, nodes: [], edges: [] },
      application: deployApplication(),
      lowered: new Map(),
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'auth-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://auth-svc.example',
    };
    const artifact = { path: '/tmp/auth.tar.gz', sha256: 'sha-auth' };
    const serialized = {
      environment: [],
      triggers: {},
      platformVariables: [],
      port: 3000,
      input: {
        key: 'COMPOSER_AUTH_INPUT',
        value: '{"stripeKey":{"$platform":{"name":"STRIPE_SECRET_KEY","secret":true}}}',
        absent: [],
      },
    };

    const result = run<LoweredResult>(
      serviceDescriptorOf(target, 'compute').deploy(ctx, provisioned, artifact, serialized),
    );

    expect(result.entities).toEqual([
      {
        kind: 'compute-service',
        id: 'auth-svc#cloud-id',
        url: 'https://auth-svc.example',
        details: {
          input: '{"stripeKey":$platform STRIPE_SECRET_KEY}',
        },
      },
    ]);
  });
});

describe("prismaCloud().nodes['s3-store'] — the service descriptor with extended outputs (§ 5)", () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };

  test('serialize surfaces bucket + the wired credentials alongside compute env writes', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = s3StoreService({
      name: 'store',
      deps: {},
      input: type({ bucket: 'string' }),
      build,
    });
    const ctx = {
      address: 'shop.store',
      node,
      graph: {
        root: { id: 'shop' },
        inputBindings: [{ serviceAddress: 'shop.store', binding: { bucket: 'streams' } }],
        edges: [],
      },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'store-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://store-svc.example',
    };
    // buildConfig would populate inputs.credentials from the wired resource's
    // lowered outputs; bucket is a key of the service's own input document.
    const config = {
      service: { port: 3000 },
      inputs: { credentials: { accessKeyId: 'AKIA123', secretAccessKey: 'sekret' } },
    };

    const result = run<MockedS3StoreSerialized>(
      serviceDescriptorOf(target, 's3-store').serialize(ctx, provisioned, config),
    );

    expect(result.bucket).toBe('streams');
    expect(result.accessKeyId).toBe('AKIA123');
    expect(result.secretAccessKey).toBe('sekret');
    // compute's own serialize product survives the extension.
    expect(result.port).toBe(3000);
    expect(Array.isArray(result.environment)).toBe(true);
  });

  test('serialize fails closed when credentials or bucket are unwired (F5)', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const provisioned = {
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://svc.example',
    };
    const ctxFor = (node: unknown, inputBindings: readonly unknown[]) =>
      ({
        address: 'shop.store',
        node,
        graph: { root: { id: 'shop' }, inputBindings, edges: [] },
        application: {
          projectId: 'shop-project#cloud-id',
          branchId: undefined,
          defaultBranchId: undefined,
          branchless: false,
        },
        opts: {},
      }) as unknown as LowerContext;
    const serialize = (ctx: LowerContext, config: unknown) =>
      run<MockedS3StoreSerialized>(
        serviceDescriptorOf(target, 's3-store').serialize(
          ctx,
          provisioned,
          config as Parameters<ReturnType<typeof serviceDescriptorOf>['serialize']>[2],
        ),
      );

    // No credentials wired (the bucket input is fine).
    const withBucket = s3StoreService({
      name: 'store',
      deps: {},
      input: type({ bucket: 'string' }),
      build,
    });
    expect(() =>
      serialize(
        ctxFor(withBucket, [{ serviceAddress: 'shop.store', binding: { bucket: 'streams' } }]),
        { service: { port: 3000 }, inputs: {} },
      ),
    ).toThrow(/must wire a 'credentials' dependency and declare a 'bucket' input key/);

    // No input schema at all — no document, so no bucket key.
    const withoutInput = s3StoreService({ name: 'store', deps: {}, build });
    expect(() =>
      serialize(ctxFor(withoutInput, []), {
        service: { port: 3000 },
        inputs: { credentials: { accessKeyId: 'AKIA123', secretAccessKey: 'sekret' } },
      }),
    ).toThrow(/must wire a 'credentials' dependency and declare a 'bucket' input key/);
  });

  test('deploy outputs carry all four S3Config field names for a consumer s3() slot', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.store',
      address: 'shop.store',
      graph: { root: { id: 'shop' }, nodes: [], edges: [] },
      application: deployApplication(),
      lowered: new Map(),
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'store-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://store-svc.example',
    };
    const artifact = { path: '/tmp/store.tar.gz', sha256: 'sha-store' };
    const serialized = {
      environment: [{ id: 'STORE_PORT-var#cloud-id', key: 'STORE_PORT' }],
      triggers: {},
      platformVariables: [],
      port: 3000,
      bucket: 'streams',
      accessKeyId: 'AKIA123',
      secretAccessKey: 'sekret',
    };

    const result = run<LoweredResult>(
      serviceDescriptorOf(target, 's3-store').deploy(ctx, provisioned, artifact, serialized),
    );

    // The four S3Config fields a consumer's s3() slot resolves by name, plus url.
    expect(result.outputs).toEqual({
      url: 'https://store-svc.example',
      projectId: 'shop-project#cloud-id',
      serviceId: 'deployment-app-of:shop.store.deployment',
      bucket: 'streams',
      accessKeyId: 'AKIA123',
      secretAccessKey: 'sekret',
    });
    // The entities are compute's, passed through untouched — an s3-store IS
    // a compute service and became nothing else. Note what is NOT here: the
    // credentials ride in the outputs (the consumer needs them) but never reach
    // an entity, which exists to be printed to a terminal.
    expect(result.entities).toEqual([
      {
        kind: 'compute-service',
        id: 'store-svc#cloud-id',
        url: 'https://store-svc.example',
      },
    ]);
  });

  test('provision + package delegate to compute unchanged, and the input document travels in the artifact', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = s3StoreService({
      name: 'store',
      deps: {},
      input: type({ bucket: 'string' }),
      build,
    });
    const ctx = {
      id: 'shop.store',
      address: 'shop.store',
      node,
      graph: {
        root: { id: 'shop' },
        inputBindings: [{ serviceAddress: 'shop.store', binding: { bucket: 'streams' } }],
        edges: [],
      },
      application: {
        projectId: 'p#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      opts: {},
    } as unknown as LowerContext;
    const provisionResult = run<MockedProvisioned>(
      serviceDescriptorOf(target, 's3-store').provision(ctx),
    );
    expect(provisionResult.serviceId).toBe('shop.store#cloud-id');
    const serialized = run<MockedS3StoreSerialized>(
      serviceDescriptorOf(target, 's3-store').serialize(
        ctx,
        { projectId: 'p#cloud-id', endpointDomain: 'https://store.example' },
        {
          service: { port: 3000 },
          inputs: { credentials: { accessKeyId: 'AKIA123', secretAccessKey: 'sekret' } },
        },
      ),
    );
    const before = recorded.pkg.length;

    const pkg = run(
      serviceDescriptorOf(target, 's3-store').package(
        ctx,
        { assembled: { dir: 'd', entry: 'server.js' }, address: 'shop.store' },
        serialized,
      ),
    );
    expect(pkg).toEqual({ path: '/tmp/shop.store.tar.gz', sha256: 'sha-shop.store' });
    expect(recorded.pkg[before]?.[0]).toMatchObject({
      inputDocument: { bucket: 'streams' },
    });
  });
});

describe('s3StoreService() authoring factory', () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };

  test("routes to the 's3-store' lowering but keeps compute's deps/expose/load", () => {
    const node = s3StoreService({
      name: 'store',
      deps: { db: rawPostgres() },
      build,
      expose: { store: rawPostgresContract },
    });
    expect(node.type).toBe('s3-store');
    expect(node.kind).toBe('service');
    expect(Object.keys(node.inputs)).toEqual(['db']);
    expect(node.expose).toEqual({ store: rawPostgresContract });
    expect(typeof node.load).toBe('function');
    expect(typeof node.input).toBe('function');
    // The reserved compute param survives the type override.
    expect(node.params.port).toBeDefined();
  });
});

describe('sharing: one module-provisioned postgres, two compute consumers — through core lowering()', () => {
  test("ONE Database + Connection; both services' env writes carry its url under their own keys", async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const build = {
      extension: '@prisma/composer/node',
      type: 'node',
      module: 'file:///test/service.ts',
      entry: 'server.js',
    };
    const root = module('shop', {}, ({ provision }) => {
      const db = provision(rawPostgres({ name: 'data' }), { id: 'data' });
      provision(compute({ name: 'auth', deps: { main: rawPostgres() }, build }), {
        id: 'auth',
        deps: {
          main: db,
        },
      });
      provision(compute({ name: 'billing', deps: { store: rawPostgres() }, build }), {
        id: 'billing',
        deps: {
          store: db,
        },
      });
      return {};
    });
    const before = {
      db: recorded.db.length,
      conn: recorded.conn.length,
      envVar: recorded.envVar.length,
    };

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {
          'shop.auth': { dir: 'modules/auth/dist/bundle', entry: 'server.js' },
          'shop.billing': { dir: 'modules/billing/dist/bundle', entry: 'server.js' },
        },
      }),
    );

    expect(recorded.db.slice(before.db)).toEqual([
      [
        'shop.data',
        {
          project: 'shop-project#cloud-id',
          region: 'inherit',
          branchId: 'br_default',
          logicalId: 'shop.data',
        },
      ],
    ]);
    expect(recorded.conn.slice(before.conn)).toEqual([
      [
        'shop.data.connection',
        {
          database: { databaseId: 'shop.data#cloud-id', databaseName: 'shop.data' },
          name: 'shop.data',
        },
      ],
    ]);

    const writes = recorded.envVar.slice(before.envVar).map(([, props]) => props);
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_AUTH_MAIN_URL',
      value: 'postgres://shop.data.connection',
      class: 'production',
    });
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_BILLING_STORE_URL',
      value: 'postgres://shop.data.connection',
      class: 'production',
    });
  });
});

describe('the platform owns DATABASE_URL — through core lowering()', () => {
  test('a deploy writes no DATABASE_URL or DATABASE_URL_POOLED variable', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const unexpected = (method: string) => (path: string) => {
      throw new Error(`unexpected ${method} ${path}`);
    };
    const managementApi = {
      POST: (path: string, init: { body?: unknown } = {}) => {
        posts.push({ path, body: init.body });
        return Promise.resolve({
          data: { data: { id: `env-${posts.length}` } },
          error: undefined,
          response: new Response(null, { status: 201 }),
        });
      },
      GET: unexpected('GET'),
      PATCH: unexpected('PATCH'),
      DELETE: unexpected('DELETE'),
    } as unknown as RealPrismaAlchemy.ManagementApiClient;
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      const db = provision(rawPostgres({ name: 'data' }), { id: 'data' });
      provision(
        compute({
          name: 'web',
          deps: { main: rawPostgres() },
          build: {
            extension: '@prisma/composer/node',
            type: 'node',
            module: 'file:///test/service.ts',
            entry: 'server.js',
          },
        }),
        { id: 'web', deps: { main: db } },
      );
      return {};
    });

    await runAsync<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: { 'shop.web': { dir: 'modules/web/dist/bundle', entry: 'server.js' } },
      }).pipe(Effect.provideService(RealPrismaAlchemy.ManagementClient, managementApi)),
    );

    const databaseUrlWrites = posts.filter(
      ({ path, body }) =>
        path === '/v1/environment-variables' &&
        typeof body === 'object' &&
        body !== null &&
        'key' in body &&
        (body.key === 'DATABASE_URL' || body.key === 'DATABASE_URL_POOLED'),
    );
    expect(databaseUrlWrites).toEqual([]);
  });
});

describe('ADR-0030: per-binding RPC service keys — mint (control.ts) + wire (descriptors/compute.ts)', () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  // A fake RPC-shaped Contract (mirrors extension.test.ts's fakeContract) — not
  // @internal/service-rpc. Proves the target reacts to the `serviceKey` param's
  // provision need alone, never to "rpc" by name (ADR-0030's
  // not-RPC-special-cased promise) — it still carries RPC_PEER_KEY as its
  // brand, since that's the only brand this target's control.ts registers.
  const fakeRpcContract: Contract<'rpc', Record<never, never>> = {
    kind: 'rpc',
    __cmp: {},
    satisfies: () => true,
  };
  const rpcLikeDep = () =>
    dependency({
      type: 'rpc',
      connection: {
        params: {
          url: string(),
          serviceKey: string({ optional: true, provision: provisionNeed(RPC_PEER_KEY) }),
        },
        hydrate: (v) => v,
      },
    });

  test("consumer's edge writes its own serviceKey var; the provider's writes the accepted set with that one key", async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      const auth = provision(
        compute({ name: 'auth', deps: {}, build, expose: { verify: fakeRpcContract } }),
        { id: 'auth' },
      );
      provision(compute({ name: 'web', deps: { auth: rpcLikeDep() }, build }), {
        id: 'web',
        deps: { auth: auth.verify },
      });
      return {};
    });
    const before = { envVar: recorded.envVar.length, serviceKey: recorded.serviceKey.length };

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {
          'shop.auth': { dir: 'modules/auth/dist/bundle', entry: 'server.js' },
          'shop.web': { dir: 'modules/web/dist/bundle', entry: 'server.js' },
        },
      }),
    );

    // One ServiceKey minted, its id carrying the edge id.
    expect(recorded.serviceKey.slice(before.serviceKey).map(([id]) => id)).toEqual([
      'shop.web.servicekey.auth',
    ]);

    const writes = recorded.envVar.slice(before.envVar).map(([, props]) => props);
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_WEB_AUTH_SERVICEKEY',
      value: 'key-for-shop.web.servicekey.auth',
      class: 'production',
    });
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_AUTH_RPC_ACCEPTED_KEYS',
      value: '["key-for-shop.web.servicekey.auth"]',
      class: 'production',
    });
  });

  test('two consumers of one provider mint two distinct edge keys; the accepted set carries both', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      const auth = provision(
        compute({ name: 'auth2', deps: {}, build, expose: { verify: fakeRpcContract } }),
        { id: 'auth2' },
      );
      provision(compute({ name: 'web1', deps: { auth: rpcLikeDep() }, build }), {
        id: 'web1',
        deps: { auth: auth.verify },
      });
      provision(compute({ name: 'web2', deps: { auth: rpcLikeDep() }, build }), {
        id: 'web2',
        deps: { auth: auth.verify },
      });
      return {};
    });
    const before = recorded.envVar.length;

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {
          'shop.auth2': { dir: 'modules/auth2/dist/bundle', entry: 'server.js' },
          'shop.web1': { dir: 'modules/web1/dist/bundle', entry: 'server.js' },
          'shop.web2': { dir: 'modules/web2/dist/bundle', entry: 'server.js' },
        },
      }),
    );

    const writes = recorded.envVar
      .slice(before)
      .map(([, props]) => props as { key: string; value: string });
    const web1Key = writes.find((w) => w.key === 'COMPOSER_SHOP_WEB1_AUTH_SERVICEKEY')?.value;
    const web2Key = writes.find((w) => w.key === 'COMPOSER_SHOP_WEB2_AUTH_SERVICEKEY')?.value;
    expect(web1Key).toBeDefined();
    expect(web2Key).toBeDefined();
    expect(web1Key).not.toBe(web2Key);

    const acceptedRaw = writes.find(
      (w) => w.key === 'COMPOSER_SHOP_AUTH2_RPC_ACCEPTED_KEYS',
    )?.value;
    if (acceptedRaw === undefined) throw new Error('expected an accepted-keys row');
    expect(JSON.parse(acceptedRaw).sort()).toEqual([web1Key, web2Key].sort());
  });

  test('a provider that exposes RPC with zero wired consumers still writes an accepted-set var — value "[]" (deny-all, closes the fail-open hole)', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      provision(compute({ name: 'auth3', deps: {}, build, expose: { verify: fakeRpcContract } }), {
        id: 'auth3',
      });
      return {};
    });
    const before = { envVar: recorded.envVar.length, serviceKey: recorded.serviceKey.length };

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: { 'shop.auth3': { dir: 'modules/auth3/dist/bundle', entry: 'server.js' } },
      }),
    );

    // No consumer, so no ServiceKey is minted.
    expect(recorded.serviceKey.slice(before.serviceKey)).toEqual([]);

    const writes = recorded.envVar.slice(before.envVar).map(([, props]) => props);
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_AUTH3_RPC_ACCEPTED_KEYS',
      value: '[]',
      class: 'production',
    });
  });

  test('a service with no `expose` never serves, so it writes no accepted-keys var', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      const auth = provision(
        compute({ name: 'auth4', deps: {}, build, expose: { verify: fakeRpcContract } }),
        { id: 'auth4' },
      );
      // storefront is a pure consumer — it exposes nothing of its own.
      provision(compute({ name: 'storefront', deps: { auth: rpcLikeDep() }, build }), {
        id: 'storefront',
        deps: { auth: auth.verify },
      });
      return {};
    });
    const before = recorded.envVar.length;

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {
          'shop.auth4': { dir: 'modules/auth4/dist/bundle', entry: 'server.js' },
          'shop.storefront': { dir: 'modules/storefront/dist/bundle', entry: 'server.js' },
        },
      }),
    );

    const writtenKeys = recorded.envVar
      .slice(before)
      .map(([, props]) => (props as { key: string }).key);
    expect(writtenKeys).not.toContain('COMPOSER_SHOP_STOREFRONT_RPC_ACCEPTED_KEYS');
    // The origin row is service-derived, not edge-derived, so the expose
    // check above does not apply to it: the non-exposing storefront still
    // gets its own origin row.
    expect(writtenKeys).toContain('COMPOSER_SHOP_STOREFRONT_ORIGIN');
  });
});

describe("streams' provisioned bearer key — one value per PROVIDER, stored on the provider", () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  // A fake streams-shaped Contract + dependency: the target reacts to the
  // `apiKey` param's need brand alone, never to "streams" by name.
  const fakeStreamsContract: Contract<'streams', Record<never, never>> = {
    kind: 'streams',
    __cmp: {},
    satisfies: () => true,
  };
  const streamsLikeDep = () =>
    dependency({
      type: 'streams',
      connection: {
        params: { url: string(), apiKey: string({ provision: provisionNeed(STREAMS_API_KEY) }) },
        hydrate: (v) => v,
      },
    });

  test('two consumers of one streams module share ONE key; the provider stores that same key', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      const events = provision(
        compute({ name: 'events', deps: {}, build, expose: { streams: fakeStreamsContract } }),
        { id: 'events' },
      );
      provision(compute({ name: 'reader', deps: { events: streamsLikeDep() }, build }), {
        id: 'reader',
        deps: { events: events.streams },
      });
      provision(compute({ name: 'writer', deps: { events: streamsLikeDep() }, build }), {
        id: 'writer',
        deps: { events: events.streams },
      });
      return {};
    });
    const before = { envVar: recorded.envVar.length, serviceKey: recorded.serviceKey.length };

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {
          'shop.events': { dir: 'modules/events/dist/bundle', entry: 'server.js' },
          'shop.reader': { dir: 'modules/reader/dist/bundle', entry: 'server.js' },
          'shop.writer': { dir: 'modules/writer/dist/bundle', entry: 'server.js' },
        },
      }),
    );

    // Both edges resolve to ONE resource id — the PROVIDER's address, not
    // the edge's — so the mint is shared (upstream auths a single API_KEY).
    expect([...new Set(recorded.serviceKey.slice(before.serviceKey).map(([id]) => id))]).toEqual([
      'shop.events.streamkey',
    ]);

    const writes = recorded.envVar.slice(before.envVar).map(([, props]) => props);
    const writtenValue = (envName: string): unknown =>
      (
        writes.find((w) => (w as { key: string }).key === envName) as
          | { value?: unknown }
          | undefined
      )?.value;
    expect(writtenValue('COMPOSER_SHOP_READER_EVENTS_APIKEY')).toBe(
      'key-for-shop.events.streamkey',
    );
    expect(writtenValue('COMPOSER_SHOP_WRITER_EVENTS_APIKEY')).toBe(
      'key-for-shop.events.streamkey',
    );

    // The provider's own reserved provider param: the same key, under the
    // name the streams entrypoint reads (address-scoped; compute's run
    // validates and re-stashes it), JSON-encoded like any service-own
    // literal param.
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_EVENTS_STREAMS_API_KEY',
      value: '"key-for-shop.events.streamkey"',
      class: 'production',
    });
  });

  test('the reserved provider param refuses two disagreeing keys for one provider (a per-edge flip would be loud)', () => {
    // The provider param writes ONE key, which is only correct while the
    // provisioner mints per provider. Drive serialize directly with two
    // inbound edges whose refs disagree — the shape a per-edge flip would
    // produce without a paired accepted-set provider param.
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'events',
      deps: {},
      build,
      expose: { streams: fakeStreamsContract },
    });
    const consumerNode = compute({ name: 'reader', deps: { events: streamsLikeDep() }, build });
    const graph = {
      root: { id: 'shop' },
      nodes: [
        { id: 'shop.events', node },
        { id: 'shop.reader', node: consumerNode },
        { id: 'shop.writer', node: consumerNode },
      ],
      edges: [
        { kind: 'dependency', from: 'shop.events', to: 'shop.reader', input: 'events' },
        { kind: 'dependency', from: 'shop.events', to: 'shop.writer', input: 'events' },
      ],
      inputBindings: [],
    };
    const ctx = {
      address: 'shop.events',
      node,
      graph,
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      provisioned: new Map([
        ['shop.reader.events', 'key-one'],
        ['shop.writer.events', 'key-two'],
      ]),
      opts: {},
    } as unknown as LowerContext;

    expect(() =>
      run<MockedSerialized>(
        serviceDescriptorOf(target, 'compute').serialize(
          ctx,
          { outputs: { projectId: 'shop-project#cloud-id' } },
          { service: { port: 3000 }, inputs: {} } as Parameters<
            ReturnType<typeof serviceDescriptorOf>['serialize']
          >[2],
        ),
      ),
    ).toThrow(/provisioned 2 distinct keys/);
  });

  test('a streams provider with no consumers mints nothing and stores no key', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      provision(
        compute({ name: 'lonely', deps: {}, build, expose: { streams: fakeStreamsContract } }),
        { id: 'lonely' },
      );
      return {};
    });
    const before = { envVar: recorded.envVar.length, serviceKey: recorded.serviceKey.length };

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: { 'shop.lonely': { dir: 'modules/lonely/dist/bundle', entry: 'server.js' } },
      }),
    );

    expect(recorded.serviceKey.slice(before.serviceKey)).toEqual([]);
    const keys = recorded.envVar
      .slice(before.envVar)
      .map(([, props]) => (props as { key: string }).key);
    expect(keys).not.toContain('COMPOSER_SHOP_LONELY_STREAMS_API_KEY');
  });
});

describe("descriptors/compute.ts's provider-param loop is generic over the registry it is handed — adding a brand is control.ts's edit alone", () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  const anyContract: Contract<'rpc', Record<never, never>> = {
    kind: 'rpc',
    __cmp: {},
    satisfies: () => true,
  };

  test('three independently-registered provider params — including a brand this test invents — each write their own row through the same unmodified serialize()', async () => {
    // Neither of these two symbols is RPC_PEER_KEY or STREAMS_API_KEY —
    // `computeDescriptor` is handed this registry as plain data and never
    // imports a brand's module, so it cannot tell a real brand from a made-
    // up one. That is the property this test pins: the loop in
    // descriptors/compute.ts needs no edit to support a new registrant.
    const brandOne = Symbol('provider-param-test/one');
    const brandTwo = Symbol('provider-param-test/two');
    const brandThree = Symbol('provider-param-test/three');
    const providerParams: ReadonlyMap<symbol, ProviderParam> = new Map([
      [
        brandOne,
        { name: 'PARAM_ONE', schema: type('string'), brand: brandOne, value: () => 'value-one' },
      ],
      [
        brandTwo,
        { name: 'PARAM_TWO', schema: type('string'), brand: brandTwo, value: () => 'value-two' },
      ],
      // A third registrant may also decline to write a row at all.
      [
        brandThree,
        {
          name: 'PARAM_THREE',
          schema: type('string'),
          brand: brandThree,
          value: () => undefined,
        },
      ],
    ]);
    const o: ResolvedCloudOptions = {
      workspaceId: 'ws_1',
      providerParams,
    };
    const node = compute({ name: 'multi', deps: {}, build, expose: { any: anyContract } });
    const ctx = {
      address: 'shop.multi',
      node,
      graph: { root: { id: 'shop' }, inputBindings: [], edges: [] },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      provisioned: new Map(),
      opts: {},
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'multi-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://multi-svc.example',
    };
    const config = { service: { port: 3000 }, inputs: {} };
    const before = recorded.envVar.length;

    // The three-brand options can't ride the shared registry, so erase the
    // precise descriptor to the registry's own type — the same assignment
    // control.ts makes when it registers the real one.
    const descriptor: NodeDescriptor = computeDescriptor(() => o);
    if (descriptor.kind !== 'service') throw new Error('expected a service descriptor');
    run<MockedSerialized>(descriptor.serialize(ctx, provisioned, config));

    const writes = recorded.envVar.slice(before).map(([, props]) => props);
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_MULTI_PARAM_ONE',
      value: '"value-one"',
      class: 'production',
    });
    expect(writes).toContainEqual({
      project: 'shop-project#cloud-id',
      key: 'COMPOSER_SHOP_MULTI_PARAM_TWO',
      value: '"value-two"',
      class: 'production',
    });
    expect(writes.map((w) => (w as { key: string }).key)).not.toContain(
      'COMPOSER_SHOP_MULTI_PARAM_THREE',
    );
  });
});

describe('a platform variable the prisma dev preflight found unset', () => {
  test('is left out of the input document the compute service writes', () => {
    const o: ResolvedCloudOptions = {
      workspaceId: 'ws_1',
      providerParams: new Map(),
    };
    const node = compute({
      name: 'billing',
      deps: {},
      input: type({ stripeKey: secretString(), 'webhookSecret?': secretString() }),
      build: {
        extension: '@prisma/composer/node',
        type: 'node',
        module: 'file:///test/service.ts',
        entry: 'server.js',
      },
    });
    const ctx = {
      address: 'shop.billing',
      node,
      graph: {
        root: { id: 'shop' },
        inputBindings: [
          {
            serviceAddress: 'shop.billing',
            binding: {
              stripeKey: secretVariable('STRIPE_SECRET_KEY'),
              webhookSecret: secretVariable('STRIPE_WEBHOOK_SECRET'),
            },
          },
        ],
        edges: [],
      },
      application: {
        projectId: 'shop-project#cloud-id',
        branchId: undefined,
        defaultBranchId: undefined,
        branchless: false,
      },
      provisioned: new Map(),
      opts: {},
      preflight: serializeDevPreflightPayload({
        absentVariables: ['STRIPE_WEBHOOK_SECRET'],
        platformVariableVersions: {},
      }),
    } as unknown as LowerContext;
    const provisioned = {
      serviceId: 'billing-svc#cloud-id',
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://billing-svc.example',
    };
    const descriptor: NodeDescriptor = computeDescriptor(() => o);
    if (descriptor.kind !== 'service') throw new Error('expected a service descriptor');
    const result = run<MockedSerialized>(
      descriptor.serialize(ctx, provisioned, { service: { port: 3000 }, inputs: {} }),
    );

    expect(result.input?.value).toBe(
      '{"stripeKey":{"$platform":{"name":"STRIPE_SECRET_KEY","secret":true}}}',
    );
  });
});

describe('name validation — fail fast on Prisma name constraints, before creating anything', () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  const bundles = { 'shop.auth': { dir: 'modules/auth/dist/bundle', entry: 'server.js' } };

  // The plain throw validatePlatformName raises becomes an Effect defect; run() (runSync)
  // re-raises it synchronously — exactly what `lower()`'s Effect.orDie surfaces
  // at deploy. Capture it directly rather than through the typed error channel.
  const lowerError = (eff: Effect.Effect<unknown, unknown, unknown>): Error => {
    try {
      run(eff);
    } catch (e) {
      return e as Error;
    }
    throw new Error('expected lowering to throw');
  };

  // Every platform name is the node's address. Each kind of row has its own length limit, and
  // `shop.<id of length n>` is n + 5 characters.
  const idForAddressOfLength = (length: number) => 'd'.repeat(length - 'shop.'.length);
  const tooLongMessage = (id: string, kind: string, min: number, max: number) =>
    `prisma-cloud: the node "shop.${id}" is ${id.length + 5} characters long, but ${kind} ` +
    `names on Prisma Cloud take ${min} to ${max} characters, and every platform name is the node's address.`;

  test('a database whose address is over the Connection limit throws at lower time, before any Database is recorded', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const id = idForAddressOfLength(53);
    const root = module('shop', {}, ({ provision }) => {
      const db = provision(rawPostgres({ name: 'db' }), { id });
      provision(compute({ name: 'auth', deps: { main: rawPostgres() }, build }), {
        id: 'auth',
        deps: {
          main: db,
        },
      });
      return {};
    });
    const before = recorded.db.length;

    const error = lowerError(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles,
      }),
    );

    // A framework authoring error naming the address and the limit — not a raw PrismaApiError.
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(tooLongMessage(id, 'Connection', 3, 52));
    expect(error.message).not.toContain('PrismaApiError');
    // It failed BEFORE creating the Database (strictly better than the mid-deploy API error).
    expect(recorded.db.length).toBe(before);
  });

  test('a database whose address is exactly at the Connection limit lowers, named by its address', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const id = idForAddressOfLength(52);
    const root = module('shop', {}, ({ provision }) => {
      provision(rawPostgres({ name: 'db' }), { id });
      return {};
    });
    const before = recorded.conn.length;

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {},
      }),
    );

    expect(recorded.conn[before]?.[1]).toHaveProperty('name', `shop.${id}`);
  });

  test('a bucket whose address is over the Bucket limit throws before any Bucket is recorded', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const id = idForAddressOfLength(101);
    const root = module('shop', {}, ({ provision }) => {
      provision(bucket({ name: 'files' }), { id });
      return {};
    });
    const before = recorded.bucket.length;

    const error = lowerError(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {},
      }),
    );

    expect(error.message).toContain(tooLongMessage(id, 'Bucket', 1, 100));
    expect(recorded.bucket.length).toBe(before);
  });

  test('a bucket whose address is over the Connection limit but within the Bucket limit lowers', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const id = idForAddressOfLength(100);
    const root = module('shop', {}, ({ provision }) => {
      provision(bucket({ name: 'files' }), { id });
      return {};
    });
    const before = recorded.bucket.length;

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: {},
      }),
    );

    expect(recorded.bucket[before]?.[1]).toHaveProperty('name', `shop.${id}`);
  });

  test('a service whose address is over the App limit throws naming the address', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const id = idForAddressOfLength(257);
    const root = module('shop', {}, ({ provision }) => {
      provision(compute({ name: 'a', deps: {}, build }), { id });
      return {};
    });
    const before = recorded.svc.length;

    const error = lowerError(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: { [`shop.${id}`]: bundles['shop.auth'] },
      }),
    );

    expect(error.message).toContain(tooLongMessage(id, 'App', 1, 256));
    expect(recorded.svc.length).toBe(before);
  });

  test('a service whose address is over the Connection limit lowers, its display name the full address', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const id = idForAddressOfLength(66);
    const root = module('shop', {}, ({ provision }) => {
      provision(compute({ name: 'a', deps: {}, build }), { id });
      return {};
    });
    const before = recorded.svc.length;

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: { [`shop.${id}`]: bundles['shop.auth'] },
      }),
    );

    expect(recorded.svc.slice(before).map(([key]) => key)).toEqual([`shop.${id}`]);
    expect(recorded.svc[before]?.[1]).toHaveProperty('displayName', `shop.${id}`);
  });

  test('a valid-name module lowers unchanged — no throw, the Database is created', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const root = module('shop', {}, ({ provision }) => {
      const db = provision(rawPostgres({ name: 'data' }), { id: 'data' });
      provision(compute({ name: 'auth', deps: { main: rawPostgres() }, build }), {
        id: 'auth',
        deps: {
          main: db,
        },
      });
      return {};
    });
    const before = recorded.db.length;

    expect(() =>
      run<undefined>(
        lowering(root, configFor(target), {
          ...lowerInputs('shop-project#cloud-id'),
          name: 'shop',
          bundles,
        }),
      ),
    ).not.toThrow();
    expect(recorded.db.length).toBe(before + 1);
  });
});

describe('topology identities on platform resources', () => {
  test.each([
    {
      environment: 'production',
      branchId: undefined,
      defaultBranchId: 'br_default',
      branchless: false,
    },
    {
      environment: 'preview',
      branchId: 'br_preview',
      defaultBranchId: undefined,
      branchless: false,
    },
    { environment: 'local dev', branchId: undefined, defaultBranchId: undefined, branchless: true },
  ])(
    '$environment preserves nested node addresses and skips identity binding in local dev',
    ({ branchId, defaultBranchId, branchless }) => {
      const target = prismaCloud({ workspaceId: 'ws_1' });
      const application = {
        projectId: 'shop-project#cloud-id',
        branchId,
        defaultBranchId,
        branchless,
      };
      const graph = { root: { id: 'shop' } };
      const before = {
        db: recorded.db.length,
        svc: recorded.svc.length,
        bucket: recorded.bucket.length,
      };

      run<LoweredResult>(
        resourceDescriptorOf(
          target,
          'raw-postgres',
        )({
          id: 'shop.auth.data',
          address: 'shop.auth.data',
          graph,
          application,
          opts: {},
        } as unknown as LowerContext),
      );
      run<MockedProvisioned>(
        serviceDescriptorOf(target, 'compute').provision({
          id: 'shop.auth.api',
          address: 'shop.auth.api',
          graph,
          application,
          opts: {},
        } as unknown as LowerContext),
      );
      run<LoweredResult>(
        resourceDescriptorOf(
          target,
          's3',
        )({
          id: 'shop.auth.files',
          address: 'shop.auth.files',
          graph,
          application,
          opts: {},
        } as unknown as LowerContext),
      );

      const [database] = recorded.db.slice(before.db).map(([, props]) => props);
      const [service] = recorded.svc.slice(before.svc).map(([, props]) => props);
      const [bucket] = recorded.bucket.slice(before.bucket).map(([, props]) => props);
      expect([database, service, bucket]).not.toContain(undefined);
      if (branchless) {
        expect(database).not.toHaveProperty('logicalId');
        expect(service).not.toHaveProperty('logicalId');
        expect(bucket).not.toHaveProperty('logicalId');
      } else {
        expect(database).toHaveProperty('logicalId', 'shop.auth.data');
        expect(service).toHaveProperty('logicalId', 'shop.auth.api');
        expect(bucket).toHaveProperty('logicalId', 'shop.auth.files');
      }
    },
  );
});

describe('platform identity: each row carries its topology node logicalId — through core lowering()', () => {
  test('App, Database and Bucket logicalIds equal the service and resource node logicalIds the topology submits', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const build = {
      extension: '@prisma/composer/node',
      type: 'node',
      module: 'file:///test/service.ts',
      entry: 'server.js',
    };
    const auth = module('auth', {}, ({ provision }) => {
      const db = provision(rawPostgres({ name: 'database' }));
      provision(compute({ name: 'service', deps: { db: rawPostgres() }, build }), {
        deps: { db },
      });
      return {};
    });
    const root = module('shop', {}, ({ provision }) => {
      provision(auth);
      provision(bucket({ name: 'files' }));
      return {};
    });
    const before = {
      svc: recorded.svc.length,
      db: recorded.db.length,
      bucket: recorded.bucket.length,
      adoptPolicy: recorded.adoptPolicy.length,
    };

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: { 'shop.auth.service': { dir: 'modules/auth/dist/bundle', entry: 'server.js' } },
      }),
    );

    const logicalIdOf = ([, props]: [string, unknown]) =>
      (props as { logicalId?: string }).logicalId;
    const rows = [
      ...recorded.svc.slice(before.svc).map((row) => `app ${logicalIdOf(row)}`),
      ...recorded.db.slice(before.db).map((row) => `database ${logicalIdOf(row)}`),
      ...recorded.bucket.slice(before.bucket).map((row) => `bucket ${logicalIdOf(row)}`),
    ].sort();
    const rowKindOfNode: Record<string, string> = {
      service: 'app',
      'raw-postgres': 'database',
      s3: 'bucket',
    };
    const nodes = composeApplicationTopology(Load(root))
      .nodes.filter((node) => node.kind !== 'module')
      .map(
        (node) =>
          `${rowKindOfNode[node.kind === 'service' ? 'service' : (node.type ?? '')]} ${node.logicalId}`,
      )
      .sort();

    expect(nodes).toEqual([
      'app shop.auth.service',
      'bucket shop.files',
      'database shop.auth.database',
    ]);
    expect(rows).toEqual(nodes);

    const policies = new Map(recorded.adoptPolicy.slice(before.adoptPolicy));
    const ownRows = [...policies].filter(([resource]) => !resource.startsWith('Connection '));
    expect(ownRows.map(([resource]) => resource)).toEqual(
      expect.arrayContaining([
        'App shop.auth.service',
        'Database shop.auth.database',
        'Bucket shop.files',
      ]),
    );
    expect(ownRows.some(([resource]) => resource.startsWith('EnvironmentVariable '))).toBe(true);
    expect(ownRows.filter(([, adopt]) => adopt !== true)).toEqual([]);
    expect(policies.has('Connection shop.auth.database.connection')).toBe(true);
    expect(policies.get('Connection shop.auth.database.connection')).toBeUndefined();
  });
});

describe('resource IDs are built from the full address, and each declares the ID the previous release used (ADR-0057)', () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  const application = {
    projectId: 'shop-project#cloud-id',
    branchId: undefined,
    defaultBranchId: 'br_default',
    branchless: false,
  };
  /** The former IDs the most recent declaration of `resource` ran under. */
  const renamedFromOf = (resource: string) =>
    recorded.renamePolicy.filter(([r]) => r === resource).at(-1)?.[1];
  const idsSince = (rows: ReadonlyArray<[string, unknown]>, before: number) =>
    rows.slice(before).map(([id]) => id);
  const shopGraph = { root: { id: 'shop' }, nodes: [], edges: [] };

  test('compute: the App and Deployment of a nested service', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const ctx = {
      id: 'shop.auth.api',
      address: 'shop.auth.api',
      graph: shopGraph,
      application,
      lowered: new Map(),
    };
    const before = { svc: recorded.svc.length, deploy: recorded.deploy.length };

    run(serviceDescriptorOf(target, 'compute').provision(ctx as unknown as LowerContext));
    run(
      serviceDescriptorOf(target, 'compute').deploy(
        ctx as unknown as LowerContext,
        {
          serviceId: 'shop.auth.api#cloud-id',
          projectId: 'shop-project#cloud-id',
          endpointDomain: 'https://shop.auth.api.example',
        },
        { path: '/tmp/api.tar.gz', sha256: 'sha-api' },
        { environment: [], triggers: {}, platformVariables: [], port: 3000 },
      ),
    );

    expect(idsSince(recorded.svc, before.svc)).toEqual(['shop.auth.api']);
    expect(renamedFromOf('App shop.auth.api')).toEqual(['auth.api-svc']);
    // The display name is the address; the provider updates it in place.
    expect(recorded.svc[before.svc]?.[1]).toHaveProperty('displayName', 'shop.auth.api');
    expect(idsSince(recorded.deploy, before.deploy)).toEqual(['shop.auth.api.deployment']);
    expect(renamedFromOf('Deployment shop.auth.api.deployment')).toEqual(['auth.api-deploy']);
  });

  test('compute: config rows, the input row, a generated value and its row, and a provider-param row', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({
      name: 'api',
      deps: { db: rawPostgres() },
      input: type({ secret: secretString() }),
      build,
    });
    const ctx = {
      address: 'shop.auth.api',
      node,
      graph: {
        root: { id: 'shop' },
        inputBindings: [
          { serviceAddress: 'shop.auth.api', binding: { secret: generatedParam({ bytes: 32 }) } },
        ],
        edges: [],
      },
      application,
      opts: {},
    } as unknown as LowerContext;
    const before = { envVar: recorded.envVar.length, generated: recorded.generated.length };
    const provisioned = {
      projectId: 'shop-project#cloud-id',
      endpointDomain: 'https://api.example',
    };

    const serialized = run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(ctx, provisioned, {
        service: { port: 3000 },
        inputs: { db: { url: 'postgres://catalog' } },
      }),
    );

    expect(idsSince(recorded.generated, before.generated)).toEqual([
      'shop.auth.api.generated.secret',
    ]);
    expect(renamedFromOf('GeneratedParam shop.auth.api.generated.secret')).toEqual([
      'COMPOSER_AUTH_API_INPUT:secret-generated',
    ]);

    const rows = idsSince(recorded.envVar, before.envVar).map((id) => [
      id,
      renamedFromOf(`EnvironmentVariable ${id}`),
    ]);
    expect(rows).toEqual([
      // Config rows: an input's dependency param, then the service's own param.
      ['shop.auth.api.env.COMPOSER_SHOP_AUTH_API_DB_URL', ['COMPOSER_AUTH_API_DB_URL-var']],
      ['shop.auth.api.env.COMPOSER_SHOP_AUTH_API_PORT', ['COMPOSER_AUTH_API_PORT-var']],
      [
        'shop.auth.api.env.COMPOSER_SHOP_AUTH_API_SECRET_GENERATED',
        ['COMPOSER_AUTH_API_SECRET_GENERATED-var'],
      ],
      // The origin is a provider param every compute service writes.
      ['shop.auth.api.env.COMPOSER_SHOP_AUTH_API_ORIGIN', ['COMPOSER_AUTH_API_ORIGIN-var']],
    ]);

    // The input row travels in the artifact. A service with no artifact gets it as a variable.
    const beforeReserve = recorded.envVar.length;
    const { reserve } = serviceDescriptorOf(target, 'compute');
    if (reserve === undefined) throw new Error('compute declares reserve');
    run(reserve(ctx, provisioned, serialized));
    expect(
      idsSince(recorded.envVar, beforeReserve).map((id) => [
        id,
        renamedFromOf(`EnvironmentVariable ${id}`),
      ]),
    ).toEqual([
      ['shop.auth.api.env.COMPOSER_SHOP_AUTH_API_INPUT', ['COMPOSER_AUTH_API_INPUT-var']],
    ]);
  });

  test('compute: an app name with `-` builds the new key with `_`, and the legacy key from the address without the app name', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = compute({ name: 'web', deps: {}, build });
    const ctx = {
      id: 'my-shop.web',
      address: 'my-shop.web',
      node,
      graph: { root: { id: 'my-shop' }, inputBindings: [], edges: [] },
      application,
      opts: {},
    } as unknown as LowerContext;
    const before = { svc: recorded.svc.length, envVar: recorded.envVar.length };

    run(serviceDescriptorOf(target, 'compute').provision(ctx));
    run<MockedSerialized>(
      serviceDescriptorOf(target, 'compute').serialize(
        ctx,
        { projectId: 'shop-project#cloud-id', endpointDomain: 'https://web.example' },
        { service: { port: 3000 }, inputs: {} },
      ),
    );

    expect(idsSince(recorded.svc, before.svc)).toEqual(['my-shop.web']);
    expect(renamedFromOf('App my-shop.web')).toEqual(['web-svc']);
    expect(recorded.svc[before.svc]?.[1]).toHaveProperty('displayName', 'my-shop.web');
    const port = 'my-shop.web.env.COMPOSER_MY_SHOP_WEB_PORT';
    expect(idsSince(recorded.envVar, before.envVar)).toContain(port);
    expect(renamedFromOf(`EnvironmentVariable ${port}`)).toEqual(['COMPOSER_WEB_PORT-var']);
  });

  test('compute: an RPC service key is named under the calling service, and a streams key under the provider', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const rpcContract: Contract<'rpc', Record<never, never>> = {
      kind: 'rpc',
      __cmp: {},
      satisfies: () => true,
    };
    const streamsContract: Contract<'streams', Record<never, never>> = {
      kind: 'streams',
      __cmp: {},
      satisfies: () => true,
    };
    const rpcDep = dependency({
      type: 'rpc',
      connection: {
        params: {
          url: string(),
          serviceKey: string({ optional: true, provision: provisionNeed(RPC_PEER_KEY) }),
        },
        hydrate: (v) => v,
      },
    });
    const streamsDep = dependency({
      type: 'streams',
      connection: {
        params: { url: string(), apiKey: string({ provision: provisionNeed(STREAMS_API_KEY) }) },
        hydrate: (v) => v,
      },
    });
    const root = module('shop', {}, ({ provision }) => {
      const auth = provision(
        compute({ name: 'auth', deps: {}, build, expose: { verify: rpcContract } }),
      );
      const events = provision(
        compute({ name: 'events', deps: {}, build, expose: { streams: streamsContract } }),
      );
      provision(compute({ name: 'web', deps: { auth: rpcDep, events: streamsDep }, build }), {
        deps: { auth: auth.verify, events: events.streams },
      });
      return {};
    });
    const before = { serviceKey: recorded.serviceKey.length, envVar: recorded.envVar.length };
    const bundle = { dir: 'dist/bundle', entry: 'server.js' };

    run<undefined>(
      lowering(root, configFor(target), {
        ...lowerInputs('shop-project#cloud-id'),
        name: 'shop',
        bundles: { 'shop.auth': bundle, 'shop.events': bundle, 'shop.web': bundle },
      }),
    );

    expect(idsSince(recorded.serviceKey, before.serviceKey).sort()).toEqual([
      'shop.events.streamkey',
      'shop.web.servicekey.auth',
    ]);
    expect(renamedFromOf('ServiceKey shop.web.servicekey.auth')).toEqual(['servicekey-web.auth']);
    expect(renamedFromOf('ServiceKey shop.events.streamkey')).toEqual(['streamskey-events']);
    // The provider-param rows the keys feed.
    const accepted = 'shop.auth.env.COMPOSER_SHOP_AUTH_RPC_ACCEPTED_KEYS';
    const streams = 'shop.events.env.COMPOSER_SHOP_EVENTS_STREAMS_API_KEY';
    expect(idsSince(recorded.envVar, before.envVar)).toEqual(
      expect.arrayContaining([accepted, streams]),
    );
    expect(renamedFromOf(`EnvironmentVariable ${accepted}`)).toEqual([
      'COMPOSER_AUTH_RPC_ACCEPTED_KEYS-var',
    ]);
    expect(renamedFromOf(`EnvironmentVariable ${streams}`)).toEqual([
      'COMPOSER_EVENTS_STREAMS_API_KEY-var',
    ]);
  });

  test('raw postgres: the Database, Connection and warm-up; the Connection is named by the address', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const before = {
      db: recorded.db.length,
      conn: recorded.conn.length,
      warm: recorded.warm.length,
    };

    run(
      resourceDescriptorOf(
        target,
        'raw-postgres',
      )({
        id: 'shop.catalog',
        address: 'shop.catalog',
        graph: shopGraph,
        application,
        opts: {},
      } as unknown as LowerContext),
    );

    expect(idsSince(recorded.db, before.db)).toEqual(['shop.catalog']);
    expect(renamedFromOf('Database shop.catalog')).toEqual(['catalog-db']);
    expect(idsSince(recorded.conn, before.conn)).toEqual(['shop.catalog.connection']);
    expect(renamedFromOf('Connection shop.catalog.connection')).toEqual(['catalog-conn']);
    expect(recorded.conn[before.conn]?.[1]).toHaveProperty('name', 'shop.catalog');
    expect(idsSince(recorded.warm, before.warm)).toEqual(['shop.catalog.warmup']);
    expect(renamedFromOf('PgWarm shop.catalog.warmup')).toEqual(['catalog-warm']);
  });

  test('raw postgres, local dev: the branchless Database is named by the address', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const before = recorded.db.length;

    run(
      resourceDescriptorOf(
        target,
        'raw-postgres',
      )({
        id: 'shop.catalog',
        address: 'shop.catalog',
        graph: shopGraph,
        application: { ...application, defaultBranchId: undefined, branchless: true },
        opts: {},
      } as unknown as LowerContext),
    );

    expect(recorded.db.slice(before)).toEqual([
      [
        'shop.catalog',
        { project: 'shop-project#cloud-id', name: 'shop.catalog', region: 'inherit' },
      ],
    ]);
    expect(renamedFromOf('Database shop.catalog')).toEqual(['catalog-db']);
  });

  test('ORM postgres: the Database, Connection, warm-up and migration', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const node = postgres({
      targetRef: '@contract',
      name: 'catalog',
      contract: dataContract(widgetContractJson),
      config: path.join(
        import.meta.dir,
        'fixtures',
        'widget-contract',
        'source',
        'prisma.config.ts',
      ),
    });
    const before = {
      db: recorded.db.length,
      conn: recorded.conn.length,
      warm: recorded.warm.length,
      migrate: recorded.pnMigrate.length,
    };

    await runAsync(
      resourceDescriptorOf(
        target,
        'postgres',
      )({
        id: 'shop.catalog',
        address: 'shop.catalog',
        node,
        graph: { root: { id: 'shop' }, edges: [], nodes: [] },
        application,
        opts: {},
      } as unknown as LowerContext),
    );

    expect(idsSince(recorded.db, before.db)).toEqual(['shop.catalog']);
    expect(renamedFromOf('Database shop.catalog')).toEqual(['catalog-db']);
    expect(idsSince(recorded.conn, before.conn)).toEqual(['shop.catalog.connection']);
    expect(renamedFromOf('Connection shop.catalog.connection')).toEqual(['catalog-conn']);
    expect(recorded.conn[before.conn]?.[1]).toHaveProperty('name', 'shop.catalog');
    expect(idsSince(recorded.warm, before.warm)).toEqual(['shop.catalog.warmup']);
    expect(renamedFromOf('PgWarm shop.catalog.warmup')).toEqual(['catalog-warm']);
    expect(idsSince(recorded.pnMigrate, before.migrate)).toEqual(['shop.catalog.migration']);
    expect(renamedFromOf('OrmMigration shop.catalog.migration')).toEqual(['catalog-migrate']);
  });

  test('bucket: the Bucket and its access key, both named by the address', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const before = { bucket: recorded.bucket.length, bucketKey: recorded.bucketKey.length };

    run(
      resourceDescriptorOf(
        target,
        's3',
      )({
        id: 'shop.uploads',
        address: 'shop.uploads',
        graph: shopGraph,
        application,
        opts: {},
      } as unknown as LowerContext),
    );

    expect(idsSince(recorded.bucket, before.bucket)).toEqual(['shop.uploads']);
    expect(renamedFromOf('Bucket shop.uploads')).toEqual(['uploads-bucket']);
    expect(recorded.bucket[before.bucket]?.[1]).toHaveProperty('name', 'shop.uploads');
    expect(idsSince(recorded.bucketKey, before.bucketKey)).toEqual(['shop.uploads.accesskey']);
    expect(renamedFromOf('BucketAccessKey shop.uploads.accesskey')).toEqual(['uploads-key']);
    expect(recorded.bucketKey[before.bucketKey]?.[1]).toHaveProperty('name', 'shop.uploads');
  });

  test('s3 credentials: one resource under the address', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const before = recorded.creds.length;

    run(
      resourceDescriptorOf(
        target,
        'credentials',
      )({
        id: 'shop.creds',
        address: 'shop.creds',
        graph: shopGraph,
        opts: {},
      } as unknown as LowerContext),
    );

    expect(idsSince(recorded.creds, before)).toEqual(['shop.creds']);
    expect(renamedFromOf('S3Credentials shop.creds')).toEqual(['creds-creds']);
  });

  test('every platform name Composer writes is the address', () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const graph = { root: { id: 'my-shop' } };
    const local = { ...application, defaultBranchId: undefined, branchless: true };
    const ctx = (address: string, app: unknown) =>
      ({ id: address, address, graph, application: app, opts: {} }) as unknown as LowerContext;
    const before = {
      svc: recorded.svc.length,
      db: recorded.db.length,
      conn: recorded.conn.length,
      bucket: recorded.bucket.length,
      bucketKey: recorded.bucketKey.length,
    };

    run(serviceDescriptorOf(target, 'compute').provision(ctx('my-shop.auth.api', application)));
    run(resourceDescriptorOf(target, 'raw-postgres')(ctx('my-shop.auth.catalog', local)));
    run(resourceDescriptorOf(target, 's3')(ctx('my-shop.auth.files', application)));

    const nameOf = (rows: ReadonlyArray<[string, unknown]>, from: number, prop = 'name') =>
      rows.slice(from).map(([id, props]) => [id, (props as Record<string, unknown>)[prop]]);
    expect(nameOf(recorded.svc, before.svc, 'displayName')).toEqual([
      ['my-shop.auth.api', 'my-shop.auth.api'],
    ]);
    expect(nameOf(recorded.db, before.db)).toEqual([
      ['my-shop.auth.catalog', 'my-shop.auth.catalog'],
    ]);
    expect(nameOf(recorded.conn, before.conn)).toEqual([
      ['my-shop.auth.catalog.connection', 'my-shop.auth.catalog'],
    ]);
    expect(nameOf(recorded.bucket, before.bucket)).toEqual([
      ['my-shop.auth.files', 'my-shop.auth.files'],
    ]);
    expect(nameOf(recorded.bucketKey, before.bucketKey)).toEqual([
      ['my-shop.auth.files.accesskey', 'my-shop.auth.files'],
    ]);
  });
});

describe('local dev: the emulators hook keys each node by its main resource ID', () => {
  // The local providers find a node's instance by the resource ID they are given, and the hook
  // records instances under its own key. A mismatch would give the node a new, empty instance.
  test('a compute service, a branchless database and a bucket', async () => {
    const target = prismaCloud({ workspaceId: 'ws_1' });
    const build = {
      extension: '@prisma/composer/node',
      type: 'node',
      module: 'file:///test/service.ts',
      entry: 'server.js',
    };
    const auth = module('auth', {}, ({ provision }) => {
      provision(compute({ name: 'api', deps: {}, build }));
      provision(rawPostgres({ name: 'catalog' }));
      provision(bucket({ name: 'files' }));
      return {};
    });
    const graph = Load(
      module('my-shop', {}, ({ provision }) => {
        provision(auth);
        return {};
      }),
    );
    const container: ContainerInstance = {
      input: { appName: 'my-shop', environment: 'production' },
      serialize: () => 'x',
    };
    ensuredNodes.length = 0;

    await runDevEmulators({ graph, container, devDir: '/dev/null/unused' });

    const application = {
      projectId: 'local',
      branchId: undefined,
      defaultBranchId: undefined,
      branchless: true,
    };
    const before = {
      svc: recorded.svc.length,
      db: recorded.db.length,
      bkt: recorded.bucket.length,
    };
    for (const { id, node } of graph.nodes) {
      const ctx = {
        id,
        address: id,
        node,
        graph,
        application,
        opts: {},
      } as unknown as LowerContext;
      if (node.kind === 'service') run(serviceDescriptorOf(target, 'compute').provision(ctx));
      if (node.kind === 'resource') run(resourceDescriptorOf(target, node.type)(ctx));
    }

    const lowered = [
      ...recorded.svc.slice(before.svc).map(([id]) => ({ address: id, kind: 'service' })),
      ...recorded.db.slice(before.db).map(([id]) => ({ address: id, kind: 'database' })),
      ...recorded.bucket.slice(before.bkt).map(([id]) => ({ address: id, kind: 'bucket' })),
    ];
    expect(lowered).toEqual([
      { address: 'my-shop.auth.api', kind: 'service' },
      { address: 'my-shop.auth.catalog', kind: 'database' },
      { address: 'my-shop.auth.files', kind: 'bucket' },
    ]);
    expect([...ensuredNodes].sort((a, b) => a.kind.localeCompare(b.kind))).toEqual(
      [...lowered].sort((a, b) => a.kind.localeCompare(b.kind)),
    );
  });
});

afterAll(() => {
  // Every resource declared anywhere in this file named exactly one former ID, except the
  // template variables' rows, which no earlier release wrote.
  const templateRows = /^EnvironmentVariable \S+\.env\.(COMPOSER__OWNS_\w+|(?!COMPOSER_)\w+)$/;
  expect(
    recorded.renamePolicy.filter(
      ([resource, former]) => former?.length !== 1 && !templateRows.test(resource),
    ),
  ).toEqual([]);
  const declared = recorded.adoptPolicy.filter(([resource]) => !resource.startsWith('Connection '));
  const variables = declared
    .map(([resource]) => resource)
    .filter((resource) => resource.startsWith('EnvironmentVariable '));
  // Every declaration site in compute.ts ran somewhere in this file: params, the input document
  // (in reserve), generated leaves and provider params.
  for (const suffix of ['_INPUT', '_GENERATED', '_RPC_ACCEPTED_KEYS', '_PORT']) {
    expect(variables.some((resource) => resource.endsWith(suffix))).toBe(true);
  }
  expect(
    new Set(
      variables.filter((resource) => !/^EnvironmentVariable \S+\.env\.COMPOSER_/.test(resource)),
    ),
  ).toEqual(
    new Set(
      [
        'apiUrl.env.API_URL',
        'databaseVariables.env.DATABASE_URL',
        'databaseVariables.env.DATABASE_URL_POOLED',
        'uploadsVariables.env.UPLOADS_ENDPOINT',
        'uploadsVariables.env.UPLOADS_BUCKET',
        'uploadsVariables.env.UPLOADS_ACCESS_KEY_ID',
        'uploadsVariables.env.UPLOADS_SECRET_ACCESS_KEY',
      ].map((id) => `EnvironmentVariable shop.${id}`),
    ),
  );
  expect(declared.filter(([, adopt]) => adopt !== true)).toEqual([]);
});

describe("prismaCloud().nodes['public-url'] — the public URL descriptor", () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  const web = compute({ name: 'web', deps: {}, build, expose: { http: rawHttpContract } });
  type Url = Parameters<typeof publicUrl>[0]['url'];

  const shop = (url: Url | { readonly resolvesTo: unknown }) =>
    module('shop', ({ environment, provision }) => {
      const svc = provision(web);
      const value =
        typeof url === 'object' && 'resolvesTo' in url
          ? (resolve([environment.name], () => url.resolvesTo) as Url)
          : url;
      provision(publicUrl({ id: 'site', url: value, target: svc.http }));
      return {};
    });

  const lowerSite = (root: ReturnType<typeof shop>): LoweredResult => {
    const graph = Load(root, { id: 'shop', environment: { name: 'production' } });
    const site = graph.nodes.find((n) => n.id === 'shop.site');
    const ctx = {
      id: 'shop.site',
      address: 'shop.site',
      node: site?.node,
      graph,
      lowered: new Map([
        [
          'shop.web',
          { serviceId: 'svc_123', url: 'https://svc_123.cdg.prisma.build', projectId: 'p' },
        ],
      ]),
      opts: {},
    } as unknown as LowerContext;
    return run<LoweredResult>(
      resourceDescriptorOf(
        prismaCloud({ workspaceId: 'ws_1' }),
        'public-url',
      )(ctx).pipe(Effect.provide(noRoutingUrlTakeoverCheck)),
    );
  };

  const lowerThroughCore = (root: ReturnType<typeof shop>, bundles: Record<string, string>) =>
    run<undefined>(
      Effect.provide(
        lowering(root, configFor(prismaCloud({ workspaceId: 'ws_1' })), {
          ...lowerInputs('shop-project#cloud-id'),
          name: 'shop',
          environment: 'production',
          bundles: Object.fromEntries(
            Object.entries(bundles).map(([address, dir]) => [address, { dir, entry: 'server.js' }]),
          ),
        }),
        noRoutingUrlTakeoverCheck,
      ),
    );

  test('prisma-build declares no resource and reports the target service URL', () => {
    const before = recorded.routingUrl.length;

    const result = lowerSite(shop(publicUrl.prismaBuild()));

    expect(recorded.routingUrl.slice(before)).toEqual([]);
    expect(result).toEqual({
      outputs: {},
      entities: [
        { kind: 'public-url', id: 'svc_123', url: 'https://svc_123.cdg.prisma.build', details: {} },
      ],
    });
  });

  test('a hostname declares one RoutingUrl under the address, and reports what is still to publish', () => {
    const before = recorded.routingUrl.length;

    const result = lowerSite(shop('Shop.COM.'));

    expect(recorded.routingUrl.slice(before)).toEqual([
      [
        'shop.site',
        {
          app: 'svc_123',
          hostname: 'shop.com',
          logicalId: 'shop.site',
          createDomainOwnership: true,
        },
      ],
    ]);
    expect(result).toEqual({
      outputs: {},
      entities: [
        {
          kind: 'public-url',
          id: 'shop.site#cloud-id',
          details: {
            hostname: 'shop.com',
            status: 'pending',
            firstUnmetCondition: 'ownershipVerified',
            setupUrl: 'https://console.prisma.test/shop.site',
            'TXT _prisma-verification.shop.com': 'token',
            'CNAME shop.com': 'switchboard.cdg.prisma.build',
          },
        },
      ],
    });
  });

  test("the RoutingUrl's app comes from the target service's Deployment, so it waits for the promote", async () => {
    const before = recorded.routingUrl.length;

    lowerThroughCore(shop('shop.com'), { 'shop.web': 'modules/web/dist' });

    expect(recorded.routingUrl.slice(before)).toEqual([
      [
        'shop.site',
        {
          app: 'deployment-app-of:shop.web.deployment',
          hostname: 'shop.com',
          logicalId: 'shop.site',
          createDomainOwnership: true,
        },
      ],
    ]);
  });

  test.each([
    ['a string', 'shop.com', 1],
    ['a hostname strategy', publicUrl.hostname('shop.com'), 1],
    ['the prisma-build strategy', publicUrl.prismaBuild(), 0],
  ])('a value that resolves to %s lowers like the literal', (_, resolved, domains) => {
    const before = recorded.routingUrl.length;

    lowerSite(shop({ resolvesTo: resolved }));

    expect(recorded.routingUrl.length - before).toBe(domains);
  });

  test('a value that resolves to anything else fails, naming the address, before any RoutingUrl', () => {
    const before = recorded.routingUrl.length;

    expect(() => lowerSite(shop({ resolvesTo: 42 }))).toThrow(
      'shop.site: url resolved to 42, which is not a hostname or a public URL strategy.',
    );
    expect(recorded.routingUrl.length).toBe(before);
  });

  test("a module's forwarded HTTP interface lowers against the concrete service inside it", async () => {
    const storefront = module(
      'storefront',
      { expose: { http: rawHttpContract } },
      ({ provision }) => ({ http: provision(web).http }),
    );
    const root = module('shop', ({ provision }) => {
      const front = provision(storefront);
      provision(publicUrl({ id: 'site', url: 'shop.com', target: front.http }));
      return {};
    });
    const before = recorded.routingUrl.length;

    lowerThroughCore(root, { 'shop.storefront.web': 'modules/web/dist' });

    expect(recorded.routingUrl.slice(before)).toEqual([
      [
        'shop.site',
        {
          app: 'deployment-app-of:shop.storefront.web.deployment',
          hostname: 'shop.com',
          logicalId: 'shop.site',
          createDomainOwnership: true,
        },
      ],
    ]);
  });
});

describe("prismaCloud().nodes['platform-variable'] — a platform variable node", () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  const mailer = compute({
    name: 'mailer',
    deps: {},
    build,
    input: type({ from: field(type('string')), key: secretString() }),
  });
  const web = compute({
    name: 'web',
    deps: {},
    build,
    input: type({ greeting: field(type('string')) }),
  });

  const shop = appRoot('shop', ({ provision }) => {
    const from = provision(variable({ name: 'EMAIL_FROM' }));
    const key = provision(variable.secret({ name: 'EMAIL_KEY' }));
    provision(variable({ name: 'UNREAD_NAME' }));
    const greeting = provision(variable({ name: 'WEB_GREETING' }));
    provision(mailer, { input: { from, key } });
    provision(web, { input: { greeting }, params: { port: 4000 } });
  });

  const lowerShop = () =>
    withEnv({ EMAIL_KEY: 'sk_planted_should_not_leak' }, () => {
      const reports: DeploymentResult[] = [];
      const stack: {
        actions: Record<string, Alchemy.Action>;
        resources: Record<string, unknown>;
      } = { actions: {}, resources: {} };
      run<undefined>(
        lowering(shop, configFor(prismaCloud({ workspaceId: 'ws_1' })), {
          ...lowerInputs('shop-project#cloud-id'),
          name: 'shop',
          environment: 'production',
          bundles: {
            'shop.mailer': { dir: 'modules/mailer/dist', entry: 'server.js' },
            'shop.web': { dir: 'modules/web/dist', entry: 'server.js' },
          },
          report: (result) => reports.push(result),
        }).pipe(Effect.provideService(Alchemy.Stack, stack as never)),
      );
      const action = stack.actions['composer-deployment-report'];
      if (action === undefined) throw new Error('expected the deployment report action');
      run<unknown>(action.Run(action.Input));
      return reports;
    });

  test('the deploy report has a line for each service and none for a platform variable node', async () => {
    const reports = await lowerShop();

    expect(reports).toHaveLength(1);
    expect(reports[0]?.nodes.map((node) => node.address).sort()).toEqual([
      'shop.mailer',
      'shop.web',
    ]);
  });

  test('its descriptor creates nothing and writes no row', () => {
    const graph = Load(shop);
    const node = graph.nodes.find((entry) => entry.id === 'shop.emailFrom')?.node;
    const ctx = { id: 'shop.emailFrom', address: 'shop.emailFrom', node, graph, opts: {} };
    const before = recorded.envVar.length;

    const result = run<LoweredResult>(
      resourceDescriptorOf(
        prismaCloud({ workspaceId: 'ws_1' }),
        'platform-variable',
      )(ctx as unknown as LowerContext),
    );

    expect(result).toEqual({ outputs: {}, entities: [] });
    expect(recorded.envVar.length).toBe(before);
  });

  test('a deploy writes a $platform marker for each plain and secret node a service reads, into its artifact', async () => {
    const before = { envVar: recorded.envVar.length, pkg: recorded.pkg.length };

    await lowerShop();

    const writes = recorded.envVar.slice(before.envVar).map(([, props]) => props);
    const packed = recorded.pkg.slice(before.pkg).map(([opts]) => opts);
    expect(packed).toContainEqual(
      expect.objectContaining({
        address: 'shop.mailer',
        inputDocument: {
          from: { $platform: { name: 'EMAIL_FROM' } },
          key: { $platform: { name: 'EMAIL_KEY', secret: true } },
        },
      }),
    );
    expect(packed).toContainEqual(
      expect.objectContaining({
        address: 'shop.web',
        inputDocument: { greeting: { $platform: { name: 'WEB_GREETING' } } },
      }),
    );
    const keys = writes.map((props) => (props as { key: string }).key);
    expect(keys).not.toContain('COMPOSER_SHOP_WEB_INPUT');
    expect(keys).not.toContain('COMPOSER_SHOP_MAILER_INPUT');
    expect(keys).not.toContain('EMAIL_FROM');
    expect(keys).not.toContain('UNREAD_NAME');
    expect(JSON.stringify(writes)).not.toContain('sk_planted');
    expect(JSON.stringify(packed)).not.toContain('sk_planted');
  });

  test("each deployment's triggers hold the rows of the nodes its service reads, and no others: a literal per-key param adds none", async () => {
    const before = recorded.deploy.length;

    await lowerShop();

    const triggersOf = (id: string) => {
      const props = recorded.deploy.slice(before).find(([deployment]) => deployment === id)?.[1];
      return Object.keys((props as { triggers: Record<string, unknown> }).triggers);
    };
    expect(triggersOf('shop.mailer.deployment')).toContain('EMAIL_FROM:updatedAt');
    expect(triggersOf('shop.mailer.deployment')).toContain('EMAIL_KEY:updatedAt');
    expect(triggersOf('shop.mailer.deployment')).not.toContain('WEB_GREETING:updatedAt');
    expect(
      triggersOf('shop.web.deployment').filter((member) => member.endsWith(':updatedAt')),
    ).toEqual(['WEB_GREETING:updatedAt']);
    expect(triggersOf('shop.web.deployment')).not.toContain('EMAIL_FROM:updatedAt');
    expect(JSON.stringify(recorded.deploy.slice(before))).not.toContain('UNREAD_NAME');
  });
});

describe("a compute service's input document travels in its artifact", () => {
  const build = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: 'file:///test/service.ts',
    entry: 'server.js',
  };
  const node = compute({
    name: 'web',
    deps: { db: rawPostgres() },
    input: type({ siteName: 'string', stripeKey: secretString(), token: secretString() }),
    build,
  });
  const application = {
    projectId: 'shop-project#cloud-id',
    branchId: undefined,
    defaultBranchId: undefined,
    branchless: false,
  };
  const provisioned = {
    serviceId: 'shop.web#cloud-id',
    projectId: 'shop-project#cloud-id',
    endpointDomain: 'https://shop.web.example',
  };
  const stripeKey = secretVariable('STRIPE_SECRET_KEY');
  const contextFor = (siteName: string) =>
    ({
      id: 'shop.web',
      address: 'shop.web',
      node,
      graph: {
        root: { id: 'shop' },
        nodes: [],
        inputBindings: [
          {
            serviceAddress: 'shop.web',
            binding: {
              siteName,
              stripeKey,
              token: generatedParam({ bytes: 32 }),
            },
          },
        ],
        params: [],
        edges: [],
      },
      application,
      opts: {},
    }) as unknown as LowerContext;
  const config = {
    service: { port: 3000 },
    inputs: { db: { url: 'postgres://catalog' } },
  };
  const serialize = (siteName: string) =>
    run<MockedSerialized>(
      serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute').serialize(
        contextFor(siteName),
        provisioned,
        config,
      ),
    );

  test('no variable and no trigger member is keyed by it; the port, connection, generated and provider rows stay variables', async () => {
    const before = recorded.envVar.length;

    const serialized = serialize('Shop');

    const keys = recorded.envVar.slice(before).map(([, props]) => (props as { key: string }).key);
    expect(keys).toEqual([
      'COMPOSER_SHOP_WEB_DB_URL',
      'COMPOSER_SHOP_WEB_PORT',
      'COMPOSER_SHOP_WEB_TOKEN_GENERATED',
      'COMPOSER_SHOP_WEB_ORIGIN',
    ]);
    expect(Object.keys(serialized.triggers)).toEqual(keys);
    expect(unwrapTriggers(serialized.triggers)['COMPOSER_SHOP_WEB_PORT']).toBe('3000');
    expect(serialized.input?.value).toBe(
      '{"siteName":"Shop","stripeKey":{"$platform":{"name":"STRIPE_SECRET_KEY","secret":true}},"token":{"$generated":"COMPOSER_SHOP_WEB_TOKEN_GENERATED","redacted":true}}',
    );
  });

  test('for a service with no artifact, reserve writes the input document as the variable it was before', async () => {
    const { reserve } = serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute');
    if (reserve === undefined) throw new Error('compute declares reserve');
    const serialized = serialize('Shop');
    const before = recorded.envVar.length;

    run(reserve(contextFor('Shop'), provisioned, serialized));

    expect(recorded.envVar.slice(before)).toEqual([
      [
        'shop.web.env.COMPOSER_SHOP_WEB_INPUT',
        {
          project: 'shop-project#cloud-id',
          key: 'COMPOSER_SHOP_WEB_INPUT',
          value:
            '{"siteName":"Shop","stripeKey":{"$platform":{"name":"STRIPE_SECRET_KEY","secret":true}},"token":{"$generated":"COMPOSER_SHOP_WEB_TOKEN_GENERATED","redacted":true}}',
          class: 'production',
        },
      ],
    ]);
  });

  test("reserve publishes the App's endpoint domain as the service's url", async () => {
    const { reserve } = serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute');
    if (reserve === undefined) throw new Error('compute declares reserve');

    const result = run<LoweredResult>(reserve(contextFor('Shop'), provisioned, serialize('Shop')));

    expect(result.outputs['url']).toBe('https://shop.web.example');
    expect(result.entities[0]).toHaveProperty('url', 'https://shop.web.example');
  });

  test('reserve writes the input document as a preview variable on the branch of an environment that has one, as serialize does for its variables', async () => {
    const { reserve } = serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute');
    if (reserve === undefined) throw new Error('compute declares reserve');
    const ctx = {
      ...contextFor('Shop'),
      application: { ...application, branchId: 'br_staging' },
    } as unknown as LowerContext;
    const before = recorded.envVar.length;
    const serialized = run<MockedSerialized>(
      serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute').serialize(
        ctx,
        provisioned,
        config,
      ),
    );
    const serializedClassesAndBranches = recorded.envVar
      .slice(before)
      .map(([, props]) => props as { class: string; branchId?: string });
    const beforeReserve = recorded.envVar.length;

    run(reserve(ctx, provisioned, serialized));

    const [reserved] = recorded.envVar.slice(beforeReserve);
    expect(reserved?.[1]).toMatchObject({
      key: 'COMPOSER_SHOP_WEB_INPUT',
      class: 'preview',
      branchId: 'br_staging',
    });
    for (const classAndBranch of serializedClassesAndBranches) {
      expect(classAndBranch).toMatchObject({ class: 'preview', branchId: 'br_staging' });
    }
  });

  test('a platform variable named by an input marker stays a trigger member', async () => {
    const descriptor = serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute');
    const serialized = serialize('Shop');
    const before = recorded.deploy.length;

    run(
      descriptor.deploy(
        contextFor('Shop'),
        provisioned,
        { path: '/tmp/shop.web.tar.gz', sha256: 'sha-shop.web' },
        serialized,
      ),
    );

    const props = recorded.deploy.slice(before)[0]?.[1] as { triggers: Record<string, unknown> };
    expect(Object.keys(props.triggers)).toContain('STRIPE_SECRET_KEY:updatedAt');
  });

  test('package packs the input document into the artifact, and a changed input document changes its path', async () => {
    const descriptor = serviceDescriptorOf(prismaCloud({ workspaceId: 'ws_1' }), 'compute');
    const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compute-input-bundle-'));
    fs.writeFileSync(path.join(bundleDir, 'main.js'), 'export default {};');
    const pack = (siteName: string) => {
      const before = recorded.pkg.length;
      run(
        descriptor.package(
          contextFor(siteName),
          { assembled: { dir: bundleDir, entry: 'server.js' }, address: 'shop.web' },
          serialize(siteName),
        ),
      );
      const opts = recorded.pkg[before]?.[0] as Parameters<typeof realPackageComputeArtifact>[0];
      return realPackageComputeArtifact(opts);
    };

    const shop = pack('Shop');
    const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'compute-input-unpacked-'));
    const untar = Bun.spawnSync({
      cmd: ['tar', '-xzf', shop.path, '-C', unpacked],
    });
    expect(untar.exitCode).toBe(0);
    const boot = JSON.parse(fs.readFileSync(path.join(unpacked, 'compute.bootstrap.json'), 'utf8'));

    expect(boot.inputDocument).toEqual({
      siteName: 'Shop',
      stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
      token: { $generated: 'COMPOSER_SHOP_WEB_TOKEN_GENERATED', redacted: true },
    });
    expect(pack('Shop').path).toBe(shop.path);
    expect(pack('Shop and more').path).not.toBe(shop.path);
  });
});

describe("prismaCloud().nodes['url-variable'] — a template Service's URL in a project variable", () => {
  const applicationHandle = () => ({
    projectId: 'shop-project#cloud-id',
    branchId: undefined,
    defaultBranchId: undefined,
    branchless: false,
  });
  const apiProvisioned = {
    serviceId: 'api#cloud-id',
    projectId: 'shop-project#cloud-id',
    endpointDomain: 'https://api.example',
  };
  const graph = {
    root: { id: 'shop' },
    nodes: [
      { id: 'shop.apiUrl', node: urlVariable({ id: 'apiUrl', name: 'API_URL', service: 'api' }) },
    ],
    edges: [],
  };
  const services = new Map([['shop.api', apiProvisioned]]);
  const urlCtx = (application: unknown) =>
    ({
      id: 'shop.apiUrl',
      address: 'shop.apiUrl',
      node: graph.nodes[0]?.node,
      graph,
      application,
      services,
      opts: {},
    }) as unknown as LowerContext;
  const deployWeb = (application: unknown) =>
    run<LoweredResult>(
      serviceDescriptorOf(prismaCloud(), 'compute').deploy(
        {
          id: 'shop.web',
          address: 'shop.web',
          graph,
          application,
          services,
          lowered: new Map(),
          opts: {},
        } as unknown as LowerContext,
        {
          serviceId: 'web#cloud-id',
          projectId: 'shop-project#cloud-id',
          endpointDomain: 'https://web.example',
        },
        { path: '/artifacts/web.tar.gz', sha256: 'sha-web' },
        { environment: [], triggers: {}, platformVariables: [], port: 3000 },
      ),
    );

  test("writes the sibling Service's URL, after a marker row that records Composer wrote it", () => {
    const before = recorded.envVar.length;

    run<LoweredResult>(
      resourceDescriptorOf(prismaCloud(), 'url-variable')(urlCtx(applicationHandle())),
    );

    expect(recorded.envVar.slice(before)).toEqual([
      [
        'shop.apiUrl.env.COMPOSER__OWNS_API_URL',
        expect.objectContaining({ key: 'COMPOSER__OWNS_API_URL', value: 'shop.api' }),
      ],
      [
        'shop.apiUrl.env.API_URL',
        expect.objectContaining({ key: 'API_URL', value: 'https://api.example' }),
      ],
    ]);
  });

  test('the URL row holds a full URL whether or not the platform reports a scheme', () => {
    for (const [domain, expected] of [
      ['https://api.example', 'https://api.example'],
      ['https://api.example/', 'https://api.example'],
      ['api.example', 'https://api.example'],
      ['http://localhost:3266', 'http://localhost:3266'],
    ]) {
      const before = recorded.envVar.length;
      run<LoweredResult>(
        resourceDescriptorOf(
          prismaCloud(),
          'url-variable',
        )({
          ...urlCtx(applicationHandle()),
          services: new Map([['shop.api', { ...apiProvisioned, endpointDomain: domain }]]),
        } as LowerContext),
      );
      expect(recorded.envVar.slice(before)[1]).toEqual([
        'shop.apiUrl.env.API_URL',
        expect.objectContaining({ value: expected }),
      ]);
    }
  });

  test('a deployment that lowers before the URL variable still waits for its row and is replaced when its value changes', () => {
    const before = recorded.deploy.length;
    const appAfterCalls = recorded.appAfter.length;

    deployWeb(applicationHandle());

    const [[, props]] = recorded.deploy.slice(before) as [
      [string, { triggers: Record<string, unknown> }],
    ];
    expect(Redacted.value(props.triggers['API_URL'] as Redacted.Redacted<string>)).toBe(
      'https://api.example',
    );
    expect(recorded.appAfter.slice(appAfterCalls)).toEqual([
      [
        'web#cloud-id',
        [{ environmentVariableId: 'shop.apiUrl.env.API_URL#cloud-id', key: 'API_URL' }],
        [],
      ],
    ]);
  });

  test('the rows are declared once per lowering, by whichever node asks first', () => {
    const application = applicationHandle();
    const before = recorded.envVar.length;

    deployWeb(application);
    run<LoweredResult>(resourceDescriptorOf(prismaCloud(), 'url-variable')(urlCtx(application)));
    deployWeb(application);

    expect(recorded.envVar.slice(before).map(([id]) => id)).toEqual([
      'shop.apiUrl.env.COMPOSER__OWNS_API_URL',
      'shop.apiUrl.env.API_URL',
    ]);
  });
});

describe("prismaCloud().nodes['resource-variables'] — a template database's or bucket's details in project variables", () => {
  const application = () => ({
    projectId: 'shop-project#cloud-id',
    branchId: undefined,
    defaultBranchId: 'main#cloud-id',
    branchless: false,
  });
  const graph = {
    root: { id: 'shop' },
    nodes: [
      { id: 'shop.database', node: rawPostgres({ name: 'database' }) },
      {
        id: 'shop.databaseVariables',
        node: resourceVariables({
          id: 'databaseVariables',
          resource: 'database',
          variables: { DATABASE_URL: 'url', DATABASE_URL_POOLED: 'pooledUrl' },
        }),
      },
      { id: 'shop.uploads', node: bucket({ name: 'uploads' }) },
      {
        id: 'shop.uploadsVariables',
        node: resourceVariables({
          id: 'uploadsVariables',
          resource: 'uploads',
          variables: {
            UPLOADS_ENDPOINT: 'url',
            UPLOADS_BUCKET: 'bucket',
            UPLOADS_ACCESS_KEY_ID: 'accessKeyId',
            UPLOADS_SECRET_ACCESS_KEY: 'secretAccessKey',
          },
        }),
      },
    ],
    edges: [],
  };
  const ctxAt = (address: string, handle: unknown) =>
    ({
      id: address,
      address,
      node: graph.nodes.find((entry) => entry.id === address)?.node,
      graph,
      application: handle,
      services: new Map(),
      opts: {},
    }) as unknown as LowerContext;

  test('writes each variable after its marker, from the database and bucket of its entry', () => {
    const before = recorded.envVar.length;

    run<LoweredResult>(
      resourceDescriptorOf(
        prismaCloud(),
        'resource-variables',
      )(ctxAt('shop.databaseVariables', application())),
    );

    expect(
      recorded.envVar.slice(before).map(([id, props]) => [id, (props as { value: unknown }).value]),
    ).toEqual([
      ['shop.databaseVariables.env.COMPOSER__OWNS_DATABASE_URL', 'shop.database'],
      ['shop.databaseVariables.env.DATABASE_URL', 'postgres://shop.database.connection'],
      ['shop.databaseVariables.env.COMPOSER__OWNS_DATABASE_URL_POOLED', 'shop.database'],
      [
        'shop.databaseVariables.env.DATABASE_URL_POOLED',
        'postgres://pooled.shop.database.connection',
      ],
      ['shop.uploadsVariables.env.COMPOSER__OWNS_UPLOADS_ENDPOINT', 'shop.uploads'],
      ['shop.uploadsVariables.env.UPLOADS_ENDPOINT', 'https://t3.storage.dev'],
      ['shop.uploadsVariables.env.COMPOSER__OWNS_UPLOADS_BUCKET', 'shop.uploads'],
      ['shop.uploadsVariables.env.UPLOADS_BUCKET', 'user-bucket-stub'],
      ['shop.uploadsVariables.env.COMPOSER__OWNS_UPLOADS_ACCESS_KEY_ID', 'shop.uploads'],
      ['shop.uploadsVariables.env.UPLOADS_ACCESS_KEY_ID', 'AKIA-BUCKET-STUB'],
      ['shop.uploadsVariables.env.COMPOSER__OWNS_UPLOADS_SECRET_ACCESS_KEY', 'shop.uploads'],
      ['shop.uploadsVariables.env.UPLOADS_SECRET_ACCESS_KEY', 'bucket-secret-stub'],
    ]);
  });

  test('the database and bucket are declared once, whether their own nodes or the variables lower first', () => {
    const handle = application();
    const dbBefore = recorded.db.length;
    const bucketBefore = recorded.bucket.length;

    run<LoweredResult>(
      resourceDescriptorOf(
        prismaCloud(),
        'resource-variables',
      )(ctxAt('shop.uploadsVariables', handle)),
    );
    const database = run<LoweredResult>(
      resourceDescriptorOf(prismaCloud(), 'raw-postgres')(ctxAt('shop.database', handle)),
    );
    run<LoweredResult>(resourceDescriptorOf(prismaCloud(), 's3')(ctxAt('shop.uploads', handle)));

    expect(recorded.db.slice(dbBefore).map(([id]) => id)).toEqual(['shop.database']);
    expect(recorded.bucket.slice(bucketBefore).map(([id]) => id)).toEqual(['shop.uploads']);
    expect(database.outputs['url']).toBe('postgres://shop.database.connection');
  });
});

describe("a database's migrate command", () => {
  const application = () => ({
    projectId: 'shop-project#cloud-id',
    branchId: undefined,
    defaultBranchId: 'main#cloud-id',
    branchless: false,
  });
  const configDirectory = path.resolve('/app');
  const codeModuleFolder = path.resolve('/repo/src');
  const codeModule = pathToFileURL(path.join(codeModuleFolder, 'module.ts')).href;
  const templateDatabase = rawPostgresNode('database', {
    migrate: 'prisma db migrate --to production',
    dir: './api',
  });
  const codeDatabase = rawPostgres({
    name: 'database',
    migrate: 'prisma db migrate --to production',
    dir: 'db',
    module: codeModule,
  });
  const web = compute({
    name: 'web',
    deps: { database: rawPostgres() },
    build: {
      extension: '@prisma/composer/node',
      type: 'node',
      module: 'file:///test/service.ts',
      entry: 'server.js',
    },
  });
  const lowerContext = (
    address: string,
    node: unknown,
    graph: unknown,
    handle: unknown,
    lowered = new Map<string, Readonly<Record<string, unknown>>>(),
  ) =>
    ({
      id: address,
      address,
      node,
      graph,
      application: handle,
      services: new Map([
        [
          'shop.web',
          { serviceId: 'web#cloud-id', projectId: 'p', endpointDomain: 'https://web.example' },
        ],
      ]),
      lowered,
      opts: { configDirectory },
    }) as unknown as LowerContext;
  const lowerDatabase = (node: unknown, graph: unknown, handle: unknown) =>
    run<LoweredResult>(
      resourceDescriptorOf(
        prismaCloud(),
        'raw-postgres',
      )(lowerContext('shop.database', node, graph, handle)),
    );
  const deployWeb = (
    graph: unknown,
    handle: unknown,
    lowered?: Map<string, Readonly<Record<string, unknown>>>,
  ) => {
    const before = recorded.appAfter.length;
    run<LoweredResult>(
      serviceDescriptorOf(prismaCloud(), 'compute').deploy(
        lowerContext('shop.web', web, graph, handle, lowered),
        { serviceId: 'web#cloud-id', projectId: 'p', endpointDomain: 'https://web.example' },
        { path: '/artifacts/web.tar.gz', sha256: 'sha-web' },
        { environment: [], triggers: {}, platformVariables: [], port: 3000 },
      ),
    );
    const [[, rows, after]] = recorded.appAfter.slice(before) as [
      [unknown, readonly { key: string }[], readonly unknown[]],
    ];
    return { rows: rows.map(({ key }) => key), after };
  };

  test('a template database runs its command in its folder under prisma.config.ts, the connection strings handed over in the process, not in its props', () => {
    const before = recorded.migration.length;
    const graph = {
      root: { id: 'shop' },
      nodes: [{ id: 'shop.database', node: templateDatabase }],
      edges: [],
    };

    lowerDatabase(templateDatabase, graph, application());

    expect(recorded.migration.slice(before)).toEqual([
      [
        'shop.database.migrate',
        {
          address: 'shop.database',
          command: 'prisma db migrate --to production',
          cwd: path.join(configDirectory, 'api'),
          connection: 'shop.database.migrate',
        },
      ],
    ]);
  });

  test('a database written in code runs its command in a folder under its authoring module', () => {
    const before = recorded.migration.length;
    const graph = {
      root: { id: 'shop' },
      nodes: [{ id: 'shop.database', node: codeDatabase }],
      edges: [],
    };

    lowerDatabase(codeDatabase, graph, application());

    expect(recorded.migration.slice(before)[0]?.[1]).toMatchObject({
      cwd: path.join(codeModuleFolder, 'db'),
    });
  });

  test("a template app's Deployment waits for the migration of the database whose variables it reads", () => {
    const handle = application();
    const graph = {
      root: { id: 'shop' },
      nodes: [
        { id: 'shop.database', node: templateDatabase },
        {
          id: 'shop.databaseVariables',
          node: resourceVariables({
            id: 'databaseVariables',
            resource: 'database',
            variables: { DATABASE_URL: 'url', DATABASE_URL_POOLED: 'pooledUrl' },
          }),
        },
      ],
      edges: [],
    };

    const { rows, after } = deployWeb(graph, handle);
    const { outputs } = lowerDatabase(templateDatabase, graph, handle);

    expect(rows).toEqual(['DATABASE_URL', 'DATABASE_URL_POOLED']);
    expect(after).toContain(outputs['migration']);
  });

  test('a Service written in code waits for the migration of a database it consumes, and only then', () => {
    const handle = application();
    const graph = {
      root: { id: 'shop' },
      nodes: [{ id: 'shop.database', node: codeDatabase }],
      edges: [{ from: 'shop.database', to: 'shop.web', input: 'database', kind: 'dependency' }],
    };
    const { outputs } = lowerDatabase(codeDatabase, graph, handle);

    const consumer = deployWeb(graph, handle, new Map([['shop.database', outputs]]));
    const unrelated = deployWeb({ ...graph, edges: [] }, application());

    expect(consumer.after).toContain(outputs['migration']);
    expect(unrelated.after).toEqual([]);
  });

  test('a database with no migrate command declares no migration', () => {
    const plain = rawPostgres({ name: 'database' });
    const before = recorded.migration.length;
    const graph = {
      root: { id: 'shop' },
      nodes: [{ id: 'shop.database', node: plain }],
      edges: [],
    };

    const { outputs } = lowerDatabase(plain, graph, application());

    expect(recorded.migration.slice(before)).toEqual([]);
    expect(outputs['migration']).toBeUndefined();
  });

  test('a template database is refused when the deploy was not given the folder of prisma.config.ts', () => {
    const graph = {
      root: { id: 'shop' },
      nodes: [{ id: 'shop.database', node: templateDatabase }],
      edges: [],
    };

    expect(() =>
      run<LoweredResult>(
        resourceDescriptorOf(
          prismaCloud(),
          'raw-postgres',
        )({
          ...lowerContext('shop.database', templateDatabase, graph, application()),
          opts: {},
        } as LowerContext),
      ),
    ).toThrow(/not given the folder of prisma.config.ts/);
  });

  test('a database with no pooler gives the direct string as the pooled one under prisma dev, to the Services and the migration alike', () => {
    const handle = { ...application(), branchless: true };
    const graph = {
      root: { id: 'shop' },
      nodes: [
        { id: 'shop.database', node: templateDatabase },
        {
          id: 'shop.databaseVariables',
          node: resourceVariables({
            id: 'databaseVariables',
            resource: 'database',
            variables: { DATABASE_URL_POOLED: 'pooledUrl' },
          }),
        },
      ],
      edges: [],
    };
    const rowsBefore = recorded.envVar.length;
    const handedBefore = handedOverConnections.length;
    connectionsHavePooler = false;
    try {
      run<LoweredResult>(
        resourceDescriptorOf(
          prismaCloud(),
          'resource-variables',
        )(lowerContext('shop.databaseVariables', graph.nodes[1]?.node, graph, handle)),
      );
    } finally {
      connectionsHavePooler = true;
    }

    const direct = 'postgres://shop.database.connection';
    expect(
      recorded.envVar
        .slice(rowsBefore)
        .find(([id]) => id.endsWith('.env.DATABASE_URL_POOLED'))?.[1],
    ).toMatchObject({ value: direct });
    expect(handedOverConnections.slice(handedBefore)).toEqual([
      ['shop.database.migrate', { DATABASE_URL: direct, DATABASE_URL_POOLED: direct }],
    ]);
  });

  test('a hosted database with no pooled string fails the deploy, never writing the direct string in its place', () => {
    const graph = {
      root: { id: 'shop' },
      nodes: [{ id: 'shop.database', node: templateDatabase }],
      edges: [],
    };
    connectionsHavePooler = false;
    try {
      expect(() => lowerDatabase(templateDatabase, graph, application())).toThrow(
        /database "shop.database" has no pooled connection string/,
      );
    } finally {
      connectionsHavePooler = true;
    }
  });

  test('rawPostgres() in code refuses a migrate command without its authoring module', () => {
    expect(() => rawPostgres({ name: 'database', migrate: 'x' } as never)).toThrow(
      /`migrate` needs `module: import.meta.url`/,
    );
  });
});
