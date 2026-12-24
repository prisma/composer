/** What a deploy does with the state of a database replacement that an earlier deploy left unfinished: Alchemy's real plan and apply with the real providers, over rows as the hosted store reads them, against a fake platform. */
import { describe, expect, test } from 'bun:test';
import * as Prisma from '@internal/prisma-provider';
import { fakePlatform, runScratch, scratchStack } from '@internal/prisma-provider/testing';
import * as Provider from 'alchemy/Provider';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import { migrateRowsOnRead } from '../layer.ts';
import { liveDatabaseRow } from '../live-database-row.ts';

type Row = Record<string, unknown>;

const NEW_INSTANCE = 'ffffffffffffffffffffffffffffffff';
const OLDER_INSTANCE = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

const program = (
  branchId: string,
  region: Prisma.Types.PrismaDatabaseRegionId,
  project = 'proj_1',
) =>
  Effect.gen(function* () {
    const database = yield* Prisma.Database('shop.db', {
      project,
      branchId,
      region,
      logicalId: 'shop.db',
    });
    const connection = yield* Prisma.Connection('shop.db.connection', {
      database,
      name: 'shop.db',
    });
    return { databaseId: database.databaseId, connectionId: connection.connectionId };
  });

const setUp = (projectRegion = 'us-east-1') => {
  const platform = fakePlatform({ projectRegion });
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([Prisma.Database, Prisma.Connection]),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(Prisma.DatabaseProvider(), Prisma.ConnectionProvider())),
    Layer.provideMerge(platform.api),
  );
  const stack = scratchStack({ providers, adopt: true, wrapState: migrateRowsOnRead }, 'recovery');
  const rows = () =>
    (stack.stored[stack.name]?.[stack.stage] ?? {}) as unknown as Record<string, Row>;
  const failure = async (effect: Parameters<typeof stack.deploy>[0]) => {
    const exit = await runScratch(Effect.exit(stack.deploy(effect)));
    if (Exit.isSuccess(exit)) throw new Error('expected the deploy to fail');
    return Cause.pretty(exit.cause);
  };
  return { platform, stack, rows, failure };
};

const replacing = (old: Row, instanceId = NEW_INSTANCE, attr?: unknown): Row => ({
  ...old,
  status: 'replacing',
  instanceId,
  props: { ...Object(old['props']), region: 'eu-west-3' },
  attr,
  deleteFirst: false,
  old,
});

const replaced = (old: Row, attr: unknown, instanceId = NEW_INSTANCE): Row => ({
  ...replacing(old, instanceId, attr),
  status: 'replaced',
});

const attrOf = (row: Row, changes: Row = {}) => ({ ...Object(row['attr']), ...changes });

describe.each([
  ['production', 'br_main'],
  ['a preview', 'br_preview'],
])('a half-finished replacement in the state of %s', (_, branch) => {
  test.each([
    ['replacing without attributes', (live: Row) => replacing(live)],
    ['replaced by itself', (live: Row) => replaced(live, attrOf(live))],
    [
      'a chain of older generations, all the same database',
      (live: Row) =>
        replaced(
          replacing(replaced(live, attrOf(live), OLDER_INSTANCE), OLDER_INSTANCE),
          attrOf(live),
        ),
    ],
    [
      'replacing over a chain of older generations',
      (live: Row) => replacing(replacing(replaced(live, attrOf(live), OLDER_INSTANCE))),
    ],
  ])('%s: the deploy goes on with the live database and its connection', async (_name, stateOf) => {
    const { platform, stack, rows } = setUp();
    const first = await runScratch(stack.deploy(program(branch, 'us-east-1')));
    rows()['shop.db'] = stateOf({ ...rows()['shop.db'] });
    platform.writes.length = 0;

    const second = await runScratch(stack.deploy(program(branch, 'us-east-1')));

    expect(second).toEqual(first);
    expect(platform.writes.filter((write) => !write.startsWith('PATCH'))).toEqual([]);
    expect([...platform.databases.keys()]).toEqual([first.databaseId]);
    expect([...platform.connections.keys()]).toEqual([first.connectionId]);
    expect(rows()['shop.db']).toMatchObject({
      status: 'updated',
      attr: { databaseId: first.databaseId },
    });
    expect(rows()['shop.db']).not.toHaveProperty('old');

    platform.writes.length = 0;
    expect(await runScratch(stack.deploy(program(branch, 'us-east-1')))).toEqual(first);
    expect(platform.writes).toEqual([]);
  });

  test.each([
    ['replacing', replacing],
    ['replaced', (old: Row, instance: string, attr: unknown) => replaced(old, attr, instance)],
  ] as const)(
    '%s with the attributes of a new database: the deploy goes on with it and deletes neither',
    async (_name, stateOf) => {
      const { platform, stack, rows } = setUp();
      const first = await runScratch(stack.deploy(program(branch, 'us-east-1')));
      const old = platform.databases.get(first.databaseId);
      if (old === undefined) throw new Error('the first deploy created no database');
      platform.databases.set(old.id, { ...old, logicalId: null });
      platform.databases.set('db_new', { ...old, id: 'db_new', region: 'eu-west-3' });
      const live = { ...rows()['shop.db'] };
      rows()['shop.db'] = stateOf(
        live,
        NEW_INSTANCE,
        attrOf(live, { databaseId: 'db_new', region: 'eu-west-3' }),
      );

      const second = await runScratch(stack.deploy(program(branch, 'inherit')));

      expect(second.databaseId).toBe('db_new');
      expect([...platform.databases.keys()].sort()).toEqual([first.databaseId, 'db_new'].sort());
      expect(platform.connections.get(second.connectionId)?.database.id).toBe('db_new');
    },
  );

  test('replacing after the live database was deleted: the deploy creates a new one', async () => {
    const { platform, stack, rows } = setUp();
    const first = await runScratch(stack.deploy(program(branch, 'us-east-1')));
    platform.databases.clear();
    platform.connections.clear();
    rows()['shop.db'] = replacing({ ...rows()['shop.db'] });

    const second = await runScratch(stack.deploy(program(branch, 'us-east-1')));

    expect(second.databaseId).not.toBe(first.databaseId);
    expect([...platform.databases.keys()]).toEqual([second.databaseId]);
    expect(platform.connections.get(second.connectionId)?.database.id).toBe(second.databaseId);
  });
});

test('a database from before logical IDs is kept when its replacement was never created', async () => {
  const { platform, stack, rows } = setUp();
  const first = await runScratch(stack.deploy(program('br_main', 'us-east-1')));
  const old = platform.databases.get(first.databaseId);
  if (old === undefined) throw new Error('the first deploy created no database');
  platform.databases.set(old.id, { ...old, logicalId: null });
  const live = { ...rows()['shop.db'] };
  rows()['shop.db'] = replacing({ ...live, attr: attrOf(live, { logicalId: null }) });

  expect(await runScratch(stack.deploy(program('br_main', 'us-east-1')))).toEqual(first);
  expect([...platform.databases.values()]).toEqual([{ ...old, logicalId: 'shop.db' }]);
});

test('a new database that was created but never recorded stops the deploy with both ids', async () => {
  const { platform, stack, rows, failure } = setUp();
  const first = await runScratch(stack.deploy(program('br_main', 'us-east-1')));
  const old = platform.databases.get(first.databaseId);
  if (old === undefined) throw new Error('the first deploy created no database');
  platform.databases.set(old.id, { ...old, logicalId: null });
  platform.databases.set('db_new', { ...old, id: 'db_new', region: 'eu-west-3' });
  const live = { ...rows()['shop.db'] };
  rows()['shop.db'] = replacing({ ...live, attr: attrOf(live, { logicalId: null }) });

  expect(await failure(program('br_main', 'us-east-1'))).toContain(
    `There are two Prisma databases for 'shop.db', and this deploy went on with neither. '${old.id}' is the one the app has used until now and holds its earlier data. 'db_new' has the logical ID`,
  );
  expect([...platform.databases.keys()].sort()).toEqual([old.id, 'db_new'].sort());
});

test('destroying the app after a half-finished replacement deletes its database once', async () => {
  const { platform, stack, rows } = setUp();
  await runScratch(stack.deploy(program('br_main', 'us-east-1')));
  const live = { ...rows()['shop.db'] };
  rows()['shop.db'] = replaced(live, attrOf(live));

  await runScratch(stack.destroy());

  expect(platform.databases.size).toBe(0);
  expect(rows()).toEqual({});
});

test('a move to another project that the platform stopped before its last step still finishes', async () => {
  const { platform, stack, rows } = setUp();
  await runScratch(stack.deploy(program('br_main', 'us-east-1')));
  platform.refuse.databaseDeletes = true;
  await runScratch(Effect.exit(stack.deploy(program('br_main', 'us-east-1', 'proj_2'))));
  expect(rows()['shop.db']?.['status']).toBe('replaced');
  expect(platform.databases.size).toBe(2);

  platform.refuse.databaseDeletes = false;
  await runScratch(stack.deploy(program('br_main', 'us-east-1', 'proj_2')));

  expect([...platform.databases.values()].map(({ projectId }) => projectId)).toEqual(['proj_2']);
});

test('the store reports no database of the same project as waiting for its old one to be deleted', async () => {
  const live = {
    resourceType: 'Prisma.Database',
    status: 'created',
    instanceId: OLDER_INSTANCE,
    props: { project: 'proj_1' },
    attr: { databaseId: 'db_1', projectId: 'proj_1' },
    downstream: [],
  };
  const stored = [
    replaced(live, attrOf(live)),
    replaced(live, attrOf(live, { databaseId: 'db_2', projectId: 'proj_2' })),
  ];
  const service = { getReplacedResources: () => Effect.succeed(stored) } as never;

  const rows = await Effect.runPromise(
    Effect.flatMap(migrateRowsOnRead(service), (store) =>
      store.getReplacedResources({ stack: 'shop', stage: 'br_main' }),
    ),
  );

  expect(rows.map((row) => Object(row.attr).databaseId)).toEqual(['db_2']);
});

test('a delete-first replacement whose delete the platform refused goes back to the old database', () => {
  const live = {
    resourceType: 'Prisma.Database',
    status: 'created',
    instanceId: OLDER_INSTANCE,
    props: { project: 'proj_1' },
    attr: { databaseId: 'db_1', projectId: 'proj_1' },
    downstream: [],
  };
  expect(liveDatabaseRow({ ...replacing(live), deleteFirst: true })).toMatchObject({
    row: { status: 'updating', instanceId: OLDER_INSTANCE, attr: { databaseId: 'db_1' } },
    olderDatabases: [],
  });
});
