/**
 * What a deploy asks before it deletes a database or a bucket: the real converge, Alchemy's real
 * plan and apply, the real lowering, and the real Database and Bucket providers, against
 * a fake Management API. Connections, access keys and the warm-up are in-test providers.
 */
import { describe, expect, test } from 'bun:test';
import {
  type ConvergeOutcome,
  convergeInProcess,
  type DataLoss,
  lower,
} from '@internal/cli/converge';
import { type ModuleBuilder, type ModuleNode, module } from '@internal/core';
import type { PrismaAppConfig } from '@internal/core/config';
import { migrateRowsOnRead } from '@internal/lowering/state';
import * as Prisma from '@internal/prisma-provider';
import { data, fakeManagementApi, page } from '@internal/prisma-provider/testing';
import * as Provider from 'alchemy/Provider';
import * as State from 'alchemy/State';
import { InMemoryService } from 'alchemy/State/InMemoryState';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { bucket } from '../bucket.ts';
import { prismaCloud } from '../exports/control.ts';
import { PgWarm } from '../pg-warm-resource.ts';
import { rawPostgres } from '../raw-postgres.ts';

const PROJECT_ID = 'proj_1';
const BRANCH_ID = 'br_default';
const CREATED_AT = '2026-12-24T00:00:00.000Z';
const URL_TEXT = 'postgres://user:pw@db.prisma.test:5432/shop';

type Row = Record<string, unknown>;
type StoredRow = Record<string, unknown> & { attr?: Row | undefined; props?: Row };

const record = (value: unknown): Row =>
  typeof value === 'object' && value !== null ? { ...value } : {};

function failure(status: number, code: string): Response {
  return Response.json({ error: { code, message: code } }, { status });
}

const PROTECTED =
  'This resource is on a protected branch. Turn off Delete Protection in project settings to delete it.';
const PROTECTED_HINT = 'Turn off Delete Protection in Console, in project settings.';

/** The Management API for projects, databases and buckets. */
function fakePlatform() {
  let deleteProtection = false;
  const databases = new Map<string, Row>();
  const buckets = new Map<string, Row>();
  const projects = new Map<string, Row>();
  const deleted: string[] = [];
  const writes: string[] = [];
  let refuseReads = false;

  const project = (id: string) => ({
    id,
    type: 'project',
    url: `https://api.prisma.test/v1/projects/${id}`,
    name: 'shop',
    createdAt: CREATED_AT,
    defaultRegion: 'us-east-1',
    workspace: { id: 'ws_1', url: 'https://api.prisma.test/v1/workspaces/ws_1', name: 'ws' },
  });
  for (const id of ['proj_1', 'proj_2']) projects.set(id, project(id));

  const branchOf = (projectId: string) => (projectId === PROJECT_ID ? BRANCH_ID : 'br_other');
  const collections = { databases, buckets, projects } as const;

  function addDatabase(id: string, fields: Row = {}): Row {
    const projectId = String(fields['projectId'] ?? PROJECT_ID);
    const row = {
      id,
      type: 'database',
      url: `https://api.prisma.test/v1/databases/${id}`,
      name: fields['name'] ?? id,
      status: 'ready',
      createdAt: CREATED_AT,
      isDefault: false,
      defaultConnectionId: `conn_${id}`,
      connections: [
        {
          id: `conn_${id}`,
          type: 'connection',
          url: `https://api.prisma.test/v1/connections/conn_${id}`,
          name: 'default',
          createdAt: CREATED_AT,
          kind: 'postgres',
          endpoints: {
            direct: { host: 'db.prisma.test', port: 5432, connectionString: URL_TEXT },
            pooled: { host: 'db.prisma.test', port: 5432, connectionString: URL_TEXT },
            accelerate: { host: 'db.prisma.test', port: 5432, connectionString: URL_TEXT },
          },
        },
      ],
      project: project(projectId),
      region: { id: 'us-east-1', name: 'US East' },
      source: { type: 'empty' },
      branchId: fields['branchId'] ?? branchOf(projectId),
      logicalId: fields['logicalId'] ?? null,
    };
    databases.set(id, row);
    return row;
  }

  function addBucket(id: string, fields: Row = {}): Row {
    const projectId = String(fields['projectId'] ?? PROJECT_ID);
    const row = {
      id,
      type: 'bucket',
      url: `https://api.prisma.test/v1/buckets/${id}`,
      name: fields['name'] ?? id,
      createdAt: CREATED_AT,
      project: project(projectId),
      branchId: fields['branchId'] ?? branchOf(projectId),
      logicalId: fields['logicalId'] ?? null,
    };
    buckets.set(id, row);
    return row;
  }

  function respond(method: string, url: URL, body: Row): Response {
    if (method !== 'GET') writes.push(`${method} ${url.pathname}`);
    const [, , collection = '', id, nested] = url.pathname.split('/');
    if (collection === 'projects' && nested === 'branches') {
      return page([
        {
          id: branchOf(id ?? ''),
          type: 'branch',
          url: `https://api.prisma.test/v1/branches/${branchOf(id ?? '')}`,
          gitName: 'main',
          isDefault: true,
          role: 'production',
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
          project: project(id ?? ''),
        },
      ]);
    }
    if (collection === 'projects' && nested === 'databases') {
      return page([...databases.values()].filter((row) => record(row['project'])['id'] === id));
    }
    if (collection !== 'databases' && collection !== 'buckets' && collection !== 'projects') {
      return failure(400, `unhandled ${method} ${url.pathname}`);
    }
    const rows = collections[collection];
    if (id === undefined) {
      if (method === 'POST') {
        const next = collection === 'buckets' ? `bkt_${rows.size + 101}` : `db_${rows.size + 101}`;
        return data(collection === 'buckets' ? addBucket(next, body) : addDatabase(next, body));
      }
      const matches = (field: string, value: unknown) => {
        const wanted = url.searchParams.get(field);
        return wanted === null || wanted === value;
      };
      return page(
        [...rows.values()].filter(
          (row) =>
            matches('logicalId', row['logicalId']) &&
            matches('branchId', row['branchId']) &&
            matches('projectId', record(row['project'])['id']),
        ),
      );
    }
    if (refuseReads) return failure(403, 'forbidden');
    const row = rows.get(id);
    if (row === undefined) return failure(404, 'not-found');
    if (method === 'DELETE') {
      if (deleteProtection) {
        return Response.json(
          { error: { code: 'client-error', message: PROTECTED, hint: PROTECTED_HINT } },
          { status: 409 },
        );
      }
      rows.delete(id);
      deleted.push(id);
      return new Response(null, { status: 204 });
    }
    if (method === 'PATCH') Object.assign(row, body);
    return data(row);
  }

  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() => respond(method, new URL(path, 'https://api.prisma.test'), record(body))),
  );
  return {
    api,
    databases,
    buckets,
    projects,
    deleted,
    writes,
    addDatabase,
    refuseReads: () => {
      refuseReads = true;
    },
    protectData: (on: boolean) => {
      deleteProtection = on;
    },
  };
}

type FakePlatform = ReturnType<typeof fakePlatform>;

function fakeProviders(platform: FakePlatform) {
  const connection = Provider.effect(
    Prisma.Connection,
    Effect.succeed({
      list: () => Effect.succeed([]),
      reconcile: () =>
        Effect.succeed({
          connectionId: 'conn_1',
          connectionName: 'shop',
          directConnectionString: Redacted.make(URL_TEXT),
        } as never),
      delete: () => Effect.void,
    }),
  );
  const accessKey = Provider.effect(
    Prisma.BucketAccessKey,
    Effect.succeed({
      list: () => Effect.succeed([]),
      reconcile: () =>
        Effect.succeed({
          endpoint: 'https://s3.prisma.test',
          bucketName: 'b',
          accessKeyId: 'k',
          secretAccessKey: Redacted.make('s'),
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
  return Layer.effect(
    Prisma.Providers,
    Provider.collection([
      Prisma.Database,
      Prisma.Bucket,
      Prisma.Connection,
      Prisma.BucketAccessKey,
    ]),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Prisma.DatabaseProvider(),
        Prisma.BucketProvider(),
        connection,
        accessKey,
        warm,
      ),
    ),
    Layer.provideMerge(platform.api),
  );
}

type Stored = NonNullable<Parameters<typeof InMemoryService>[0]>;

const accept = async (): Promise<void> => {};
const decline = async (losses: readonly DataLoss[]): Promise<void> => {
  if (losses.length > 0) throw new Error('declined');
};

/** One environment of the app `shop`, deployed as often as the test wants. `hosted` reads the state as Prisma Cloud's own store does; without it, the state is a layer of the user's own. */
function environment({ hosted = false }: { readonly hosted?: boolean } = {}) {
  const platform = fakePlatform();
  const stored: Stored = {};
  const extensionIn = (region: 'us-east-1' | 'eu-west-3') => ({
    ...prismaCloud({ workspaceId: 'ws_1', region }),
    providers: () => fakeProviders(platform) as never,
  });
  const extension = extensionIn('us-east-1');
  const configIn = (region: 'us-east-1' | 'eu-west-3'): PrismaAppConfig => ({
    extensions: [extensionIn(region)],
    state: {
      extension: extension.id,
      create: () =>
        Layer.effect(
          State.State,
          Effect.cached(
            hosted
              ? Effect.flatMap(InMemoryService(stored), migrateRowsOnRead)
              : InMemoryService(stored),
          ),
        ) as never,
    },
  });

  async function deploy(
    app: ModuleNode,
    options: {
      readonly approve?: (losses: readonly DataLoss[]) => Promise<void>;
      readonly permitted?: boolean;
      readonly projectId?: string;
      readonly region?: 'eu-west-3';
      readonly operation?: 'deploy' | 'destroy';
    } = {},
  ): Promise<{ readonly outcome: ConvergeOutcome; readonly asked: readonly DataLoss[][] }> {
    const asked: DataLoss[][] = [];
    const projectId = options.projectId ?? PROJECT_ID;
    const alreadyDeleted = platform.deleted.length;
    const container = extension.container?.deserialize(
      JSON.stringify({
        input: { appName: 'shop', environment: 'production' },
        projectId,
        defaultBranchId: projectId === PROJECT_ID ? BRANCH_ID : 'br_other',
      }),
    );
    if (container === undefined) throw new Error('prismaCloud() has a container');
    const outcome = await convergeInProcess({
      operation: options.operation ?? 'deploy',
      stack: lower(app, configIn(options.region ?? 'us-east-1'), {
        name: 'shop',
        environment: 'production',
        bundles: {},
        containers: new Map([[extension.id, container]]),
        preflightPayloads: new Map(),
      }),
      stage: BRANCH_ID,
      cwd: process.cwd(),
      env: {},
      output: () => {},
      dataLoss:
        options.permitted === true
          ? 'permitted'
          : {
              app: 'shop',
              resources: extension.dataResources ?? {},
              approve: async (losses) => {
                asked.push([...losses]);
                await (options.approve ?? decline)(losses);
              },
            },
    });
    if (options.permitted !== true) {
      const named = new Set(asked.flat().map(({ platformId }) => platformId));
      expect(platform.deleted.slice(alreadyDeleted).filter((id) => !named.has(id))).toEqual([]);
    }
    return { outcome, asked };
  }

  const rows = (): Record<string, StoredRow> => {
    const stages = Object.values(stored)[0] ?? {};
    return (stages[BRANCH_ID] ?? {}) as unknown as Record<string, StoredRow>;
  };
  const row = (fqn: string): StoredRow => {
    const found = rows()[fqn];
    if (found === undefined) throw new Error(`no row ${fqn} in ${Object.keys(rows()).join(', ')}`);
    return found;
  };
  return { platform, deploy, rows, row };
}

const database = () => rawPostgres({ name: 'catalog' });
const withCatalog = () =>
  module('shop', {}, ({ provision }) => {
    provision(database(), { id: 'catalog' });
    provision(bucket({ name: 'files' }), { id: 'files' });
    return {};
  });
const withFilesOnly = () =>
  module('shop', {}, ({ provision }) => {
    provision(bucket({ name: 'files' }), { id: 'files' });
    return {};
  });
const empty = () => module('shop', {}, () => ({}));

async function deployed() {
  const env = environment();
  const first = await env.deploy(withCatalog());
  expect(first.outcome).toEqual({ kind: 'applied' });
  expect(first.asked).toEqual([[]]);
  expect([...env.platform.databases.keys()]).toEqual(['db_101']);
  expect([...env.platform.buckets.keys()]).toEqual(['bkt_101']);
  env.platform.writes.length = 0;
  return env;
}

describe('a database or bucket whose address is gone', () => {
  type Kind = 'database' | 'bucket';
  const provisionKind = (
    { provision }: Pick<ModuleBuilder, 'provision'>,
    kind: Kind,
    id: string,
  ) => {
    if (kind === 'database') provision(database(), { id });
    else provision(bucket({ name: 'files' }), { id });
  };
  const kinds = {
    database: {
      id: 'catalog',
      stays: { kind: 'bucket', id: 'files' },
      lost: {
        address: 'shop.catalog',
        platformId: 'db_101',
        deleteCommand: 'prisma postgres delete db_101 --project proj_1 --confirm db_101',
      },
    },
    bucket: {
      id: 'files',
      stays: { kind: 'database', id: 'catalog' },
      lost: {
        address: 'shop.files',
        platformId: 'bkt_101',
        deleteCommand: 'prisma bucket delete bkt_101 --confirm bkt_101',
      },
    },
  } as const;

  for (const kind of ['database', 'bucket'] as const) {
    const { id, stays, lost } = kinds[kind];
    const app = (change: 'removed' | 'renamed' | 'moved') =>
      module('shop', {}, (root) => {
        provisionKind(root, stays.kind, stays.id);
        if (change === 'renamed') provisionKind(root, kind, 'renamed');
        if (change === 'moved') {
          const store = module('store', {}, (h) => {
            provisionKind(h, kind, id);
            return {};
          });
          root.provision(store, { id: 'store' });
        }
        return {};
      });

    for (const change of ['removed', 'renamed', 'moved'] as const) {
      test(`${kind} ${change}: a deploy nobody approves changes nothing, and an approved one deletes it`, async () => {
        const { platform, deploy, rows } = await deployed();
        const before = Object.keys(rows());

        const declined = await deploy(app(change));

        expect(declined.outcome).toMatchObject({ kind: 'declined' });
        expect(declined.asked).toEqual([[{ ...lost, kind, cause: { kind: 'removed' } }]]);
        expect(platform.writes).toEqual([]);
        expect(Object.keys(rows())).toEqual(before);

        const approved = await deploy(app(change), { approve: accept });

        expect(approved.outcome).toEqual({ kind: 'applied' });
        expect(platform.deleted).toEqual([lost.platformId]);
      });
    }
  }

  test('a database in a renamed module is asked about under its full address', async () => {
    const { deploy } = environment();
    const withModule = (id: string) =>
      module('shop', {}, ({ provision }) => {
        const storage = module('storage', {}, (h) => {
          h.provision(database(), { id: 'db' });
          return {};
        });
        provision(storage, { id });
        return {};
      });
    await deploy(withModule('storage'));

    const { asked } = await deploy(withModule('media'));

    expect(asked[0]).toHaveLength(1);
    expect(asked[0]?.[0]).toMatchObject({ address: 'shop.storage.db' });
  });

  test('one deleted by hand is not asked about', async () => {
    const { platform, deploy } = await deployed();
    platform.databases.delete('db_101');

    const { outcome, asked } = await deploy(withFilesOnly());

    expect(outcome).toEqual({ kind: 'applied' });
    expect(asked).toEqual([[]]);
  });

  test('when the platform refuses to say whether it exists, the deploy fails and changes nothing', async () => {
    const { platform, deploy } = await deployed();
    platform.refuseReads();

    const { outcome } = await deploy(empty(), { approve: accept });

    expect(outcome.kind).toBe('failed');
    expect(platform.writes).toEqual([]);
  });

  test('a row with removalPolicy retain is not asked about, because the apply keeps the database', async () => {
    const { platform, deploy, row } = await deployed();
    row('shop.catalog')['removalPolicy'] = 'retain';

    const { outcome, asked } = await deploy(withFilesOnly());

    expect(outcome).toEqual({ kind: 'applied' });
    expect(asked).toEqual([[]]);
    expect(platform.deleted).toEqual([]);
  });

  test('destroy and prisma dev, which permit data loss, ask nothing and delete it', async () => {
    const { platform, deploy } = await deployed();

    const { outcome } = await deploy(withCatalog(), { permitted: true, operation: 'destroy' });

    expect(outcome).toEqual({ kind: 'applied' });
    expect([...platform.deleted].sort()).toEqual(['bkt_101', 'db_101']);
  });
});

describe('a database whose address stays', () => {
  test('moving the app to another project asks, and says which setting changed', async () => {
    const { platform, deploy } = await deployed();

    const declined = await deploy(withCatalog(), { projectId: 'proj_2' });

    expect(declined.outcome).toMatchObject({ kind: 'declined' });
    expect(declined.asked[0]).toContainEqual(
      expect.objectContaining({
        address: 'shop.catalog',
        platformId: 'db_101',
        cause: {
          kind: 'replaced',
          changes: expect.arrayContaining([{ name: 'project', from: 'proj_1', to: 'proj_2' }]),
        },
      }),
    );
    expect(platform.writes).toEqual([]);

    const approved = await deploy(withCatalog(), { projectId: 'proj_2', approve: accept });

    expect(approved.outcome).toEqual({ kind: 'applied' });
    expect(platform.deleted).toContain('db_101');
    expect([...platform.databases.values()].map((db) => record(db['project'])['id'])).toEqual([
      'proj_2',
    ]);
  });

  test('one deleted by hand while the code still declares it is not asked about', async () => {
    const { platform, deploy } = await deployed();
    platform.databases.delete('db_101');

    const { outcome, asked } = await deploy(withCatalog());

    expect(outcome).toEqual({ kind: 'applied' });
    expect(asked).toEqual([[]]);
  });

  for (const status of ['replaced', 'replacing'] as const) {
    test(`an earlier database under a ${status} row is asked about, and the current one is not`, async () => {
      const { platform, deploy, row } = await deployed();
      const current = row('shop.catalog');
      const old = platform.addDatabase('db_old');
      Object.assign(current, {
        status,
        deleteFirst: false,
        old: {
          ...withoutOld(current),
          status: 'created',
          instanceId: 'earlier',
          attr: { ...current.attr, databaseId: old['id'], logicalId: null },
        },
      });

      const { outcome, asked } = await deploy(withCatalog());

      expect(outcome).toMatchObject({ kind: 'declined' });
      expect(asked).toEqual([
        [expect.objectContaining({ platformId: 'db_old', cause: { kind: 'left-over' } })],
      ]);

      expect((await deploy(withCatalog(), { approve: accept })).outcome).toEqual({
        kind: 'applied',
      });
      expect(platform.deleted).toEqual(['db_old']);
    });
  }

  test('an earlier database is asked about when the plan updates the current one', async () => {
    const { platform, deploy, row } = await deployed();
    const current = row('shop.catalog');
    platform.addDatabase('db_old');
    Object.assign(current, {
      status: 'replaced',
      deleteFirst: false,
      attr: { ...current.attr, databaseName: 'renamed-in-console', logicalId: 'other' },
      old: {
        ...withoutOld(current),
        status: 'created',
        instanceId: 'earlier',
        attr: { ...current.attr, databaseId: 'db_old', logicalId: null },
      },
    });

    const { asked } = await deploy(withCatalog());

    expect(asked[0]?.map(({ platformId }) => platformId)).toEqual(['db_old']);
  });
});

test("Prisma Cloud's Delete Protection stops an agreed deletion with its own message, and the same deploy finishes once it is off", async () => {
  const { platform, deploy } = await deployed();
  const renamedBoth = module('shop', {}, ({ provision }) => {
    provision(database(), { id: 'products' });
    provision(bucket({ name: 'files' }), { id: 'uploads' });
    return {};
  });
  platform.protectData(true);

  const stopped = await deploy(renamedBoth, { approve: accept });

  expect(stopped.outcome).toMatchObject({ kind: 'failed' });
  expect(JSON.stringify(stopped.outcome)).toContain(PROTECTED);
  expect(platform.deleted).toEqual([]);
  expect([...platform.databases.values()].map(({ logicalId }) => logicalId)).toEqual([
    'shop.catalog',
    'shop.products',
  ]);

  platform.protectData(false);
  const { outcome, asked } = await deploy(renamedBoth, { approve: accept });

  expect(asked[0]?.map(({ address }) => address).sort()).toEqual(['shop.catalog', 'shop.files']);
  expect(outcome).toEqual({ kind: 'applied' });
  expect(platform.deleted.sort()).toEqual(['bkt_101', 'db_101']);
});

/** A copy of the row without its own old generation; attributes may hold Redacted values, which structuredClone refuses. */
function withoutOld(row: StoredRow): StoredRow {
  const { old: _old, ...rest } = row;
  return { ...rest, attr: { ...row.attr }, props: { ...row.props } };
}

test('moving away from a replacement that did not finish asks about both databases', async () => {
  const { platform, deploy, row } = await deployed();
  const current = row('shop.catalog');
  platform.addDatabase('db_old');
  Object.assign(current, {
    status: 'replaced',
    deleteFirst: false,
    old: {
      ...withoutOld(current),
      status: 'created',
      instanceId: 'earlier',
      attr: { ...current.attr, databaseId: 'db_old', logicalId: null },
    },
  });

  const { asked } = await deploy(withCatalog(), { projectId: 'proj_2' });

  const databases = asked[0]?.filter(({ kind }) => kind === 'database');
  expect(databases?.map(({ platformId, cause }) => [platformId, cause.kind])).toEqual([
    ['db_101', 'replaced'],
    ['db_old', 'left-over'],
  ]);
});

test('a changed region stops the deploy while planning, with its own text and no question', async () => {
  const { platform, deploy } = await deployed();

  const { outcome, asked } = await deploy(withCatalog(), { region: 'eu-west-3', approve: accept });

  expect(outcome.kind).toBe('failed');
  expect(JSON.stringify(outcome)).toContain("A database can't move to another region");
  expect(asked).toEqual([]);
  expect(platform.writes).toEqual([]);
});

describe("a replacement that 0.47.0 left unfinished in Prisma Cloud's own state", () => {
  const states: Readonly<Record<string, (live: StoredRow) => StoredRow>> = {
    replacing: (live) => ({ ...live, status: 'replacing', attr: undefined }),
    replaced: (live) => ({ ...live, status: 'replaced' }),
  };

  for (const [status, half] of Object.entries(states)) {
    test(`${status}: the deploy goes on with the live database, asks nothing and deletes nothing`, async () => {
      const { platform, deploy, row, rows } = environment({ hosted: true });
      await deploy(withCatalog());
      const live = { ...withoutOld(row('shop.catalog')), instanceId: 'earlier' };
      rows()['shop.catalog'] = {
        ...half({ ...live, instanceId: 'newer' }),
        deleteFirst: false,
        old: live,
      };

      const { outcome, asked } = await deploy(withCatalog());

      expect(outcome).toEqual({ kind: 'applied' });
      expect(asked).toEqual([[]]);
      expect(platform.deleted).toEqual([]);
      expect(row('shop.catalog')).toMatchObject({
        status: 'updated',
        attr: { databaseId: 'db_101' },
      });
    });
  }
});

test('with a state layer of your own, an old database that its replacement did not find is kept until somebody names it', async () => {
  const { platform, deploy, row, rows } = await deployed();
  Object.assign(platform.databases.get('db_101') ?? {}, { logicalId: null });
  const live = withoutOld(row('shop.catalog'));
  rows()['shop.catalog'] = {
    ...live,
    status: 'replacing',
    instanceId: 'newer',
    attr: undefined,
    deleteFirst: false,
    old: live,
  };

  const { outcome, asked } = await deploy(withCatalog());

  expect(outcome).toMatchObject({ kind: 'declined' });
  expect(asked[0]).toMatchObject([
    { address: 'shop.catalog', platformId: 'db_101', cause: { kind: 'left-over' } },
  ]);
  expect([...platform.databases.keys()]).toEqual(['db_101']);
});

describe('the database the app uses is never deleted, even when the deletion is approved', () => {
  type Environment = Awaited<ReturnType<typeof deployed>>;

  const LEFTOVERS: readonly {
    readonly name: string;
    readonly damage: (env: Environment) => void;
    readonly platformId?: string;
  }[] = [
    {
      name: 'an old generation of its own row names it',
      damage: ({ row }) => {
        const current = row('shop.catalog');
        Object.assign(current, {
          status: 'replaced',
          deleteFirst: false,
          old: { ...withoutOld(current), status: 'created', instanceId: 'earlier' },
        });
      },
    },
    {
      name: 'its row is a replacement without attributes, and the old generation names it',
      damage: ({ row }) => {
        const current = row('shop.catalog');
        const old = { ...withoutOld(current), status: 'created', instanceId: 'earlier' };
        Object.assign(current, {
          status: 'replacing',
          deleteFirst: false,
          attr: undefined,
          old,
        });
      },
    },
    {
      name: "another row, under a former release's name, names it",
      damage: ({ rows, row }) => {
        rows()['catalog-db'] = {
          ...withoutOld(row('shop.catalog')),
          fqn: 'catalog-db',
          logicalId: 'catalog-db',
          instanceId: 'someone-else',
        };
      },
    },
    {
      name: 'a removed row names a database that holds the address of a node whose own database is gone',
      platformId: 'db_live',
      damage: ({ platform, rows, row }) => {
        platform.databases.delete('db_101');
        platform.addDatabase('db_live', { logicalId: 'shop.catalog' });
        const copy = withoutOld(row('shop.catalog'));
        rows()['stray'] = {
          ...copy,
          fqn: 'stray',
          logicalId: 'stray',
          instanceId: 'someone-else',
          attr: { ...copy.attr, databaseId: 'db_live' },
        };
      },
    },
  ];

  for (const { name, damage, platformId = 'db_101' } of LEFTOVERS) {
    test(name, async () => {
      const env = await deployed();
      damage(env);

      const { outcome, asked } = await env.deploy(withCatalog(), { approve: accept });

      expect(outcome).toMatchObject({
        kind: 'data-at-risk',
        resources: [{ platformId, kind: 'database' }],
      });
      expect(asked).toEqual([]);
      expect(env.platform.databases.has(platformId)).toBe(true);
      expect(env.platform.writes).toEqual([]);
    });

    test(`${name}: without the check, the providers still keep it`, async () => {
      const env = await deployed();
      damage(env);

      await env.deploy(withCatalog(), { permitted: true });

      expect(env.platform.deleted).toEqual([]);
      expect(env.platform.databases.has(platformId)).toBe(true);
    });
  }
});

describe('rows a deploy no longer writes', () => {
  for (const live of ['created', 'creating'] as const) {
    test(`an old row beside the ${live} one of the same address is left over, with its ID in the name`, async () => {
      const { platform, deploy, rows, row } = await deployed();
      const current = row('shop.catalog');
      platform.addDatabase('db_second');
      rows()['catalog-db'] = {
        ...withoutOld(current),
        fqn: 'catalog-db',
        logicalId: 'catalog-db',
        instanceId: 'someone-else',
        attr: { ...current.attr, databaseId: 'db_second', logicalId: null },
      };
      if (live === 'creating') {
        platform.databases.delete('db_101');
        Object.assign(current, { status: 'creating', attr: undefined });
      }

      const { outcome, asked } = await deploy(withCatalog());

      expect(outcome).toMatchObject({ kind: 'declined' });
      expect(asked).toEqual([
        [
          expect.objectContaining({
            address: 'shop.catalog',
            platformId: 'db_second',
            cause: { kind: 'left-over' },
          }),
        ],
      ]);
      expect((await deploy(withCatalog(), { approve: accept })).outcome.kind).toBe('applied');
      expect(platform.deleted).toEqual(['db_second']);
    });
  }

  test('two rows of one address whose entry is gone are both asked about', async () => {
    const { platform, deploy, rows, row } = await deployed();
    const current = row('shop.catalog');
    platform.addDatabase('db_second');
    rows()['catalog-db'] = {
      ...withoutOld(current),
      fqn: 'catalog-db',
      logicalId: 'catalog-db',
      instanceId: 'someone-else',
      attr: { ...current.attr, databaseId: 'db_second', logicalId: null },
    };

    const { asked } = await deploy(withFilesOnly());

    const removed = { address: 'shop.catalog', cause: { kind: 'removed' } };
    expect(asked[0]).toHaveLength(2);
    expect(asked[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...removed, platformId: 'db_101' }),
        expect.objectContaining({ ...removed, platformId: 'db_second' }),
      ]),
    );
    expect(platform.deleted).toEqual([]);
  });

  test('a database that two generations of a removed row name is asked about once, as removed', async () => {
    const { platform, deploy, row } = await deployed();
    const current = row('shop.catalog');
    Object.assign(current, {
      status: 'replaced',
      deleteFirst: false,
      old: { ...withoutOld(current), status: 'created', instanceId: 'earlier' },
    });

    const { asked } = await deploy(withFilesOnly());

    expect(asked).toEqual([
      [expect.objectContaining({ platformId: 'db_101', cause: { kind: 'removed' } })],
    ]);
    expect((await deploy(withFilesOnly(), { approve: accept })).outcome.kind).toBe('applied');
    expect(platform.databases.size).toBe(0);
  });

  test('a database keeps the address of its node when its logical ID on the platform changed', async () => {
    const { platform, deploy } = await deployed();
    Object.assign(platform.databases.get('db_101') ?? {}, { logicalId: 'shop.other' });

    const { asked } = await deploy(withFilesOnly());

    expect(asked[0]).toEqual([
      expect.objectContaining({ address: 'shop.catalog', platformId: 'db_101' }),
    ]);
  });

  test('a row of an older release is asked about under the address of its node, and an entry at that address keeps it', async () => {
    for (const logicalId of [null, 'shop.catalog']) {
      const { platform, deploy, rows, row } = await deployed();
      Object.assign(platform.databases.get('db_101') ?? {}, { logicalId });
      const legacy = withoutOld(row('shop.catalog'));
      delete legacy.attr?.['logicalId'];
      rows()['catalog-db'] = { ...legacy, fqn: 'catalog-db', logicalId: 'catalog-db' };
      delete rows()['shop.catalog'];

      const { asked } = await deploy(withFilesOnly());

      expect(asked[0]).toHaveLength(1);
      expect(asked[0]?.[0]).toMatchObject({ address: 'shop.catalog', platformId: 'db_101' });

      const renamed = module('shop', {}, ({ provision }) => {
        provision(rawPostgres({ name: 'products' }), { id: 'catalog' });
        provision(bucket({ name: 'files' }), { id: 'files' });
        return {};
      });
      expect(await deploy(renamed)).toEqual({ outcome: { kind: 'applied' }, asked: [[]] });
      expect(platform.deleted).toEqual([]);
      expect((await deploy(withFilesOnly(), { approve: accept })).outcome.kind).toBe('applied');
      expect(platform.deleted).toEqual(['db_101']);
    }
  });

  test('an interrupted create without attributes blocks no later deploy, and its database survives when the state never recorded it', async () => {
    const { platform, deploy, row } = await deployed();
    Object.assign(row('shop.catalog'), {
      status: 'creating',
      attr: undefined,
      instanceId: 'other',
    });

    const { outcome, asked } = await deploy(withFilesOnly());

    expect(asked).toEqual([[]]);
    expect(outcome).toEqual({ kind: 'applied' });
    expect(platform.deleted).toEqual([]);
  });

  test('an interrupted create whose stored settings crash the provider blocks no later deploy', async () => {
    const { deploy, row } = await deployed();
    Object.assign(row('shop.catalog'), { status: 'creating', attr: undefined, props: undefined });

    const { outcome, asked } = await deploy(withFilesOnly());

    expect(asked).toEqual([[]]);
    expect(outcome).toEqual({ kind: 'applied' });
  });

  test('a database that becomes a bucket at the same address is not deleted', async () => {
    const { platform, deploy } = await deployed();
    const asBucket = module('shop', {}, ({ provision }) => {
      provision(bucket({ name: 'catalog' }), { id: 'catalog' });
      provision(bucket({ name: 'files' }), { id: 'files' });
      return {};
    });

    const { asked } = await deploy(asBucket);

    expect(asked).toEqual([[]]);
    expect(platform.deleted).toEqual([]);
    expect(platform.databases.has('db_101')).toBe(true);
  });
});
