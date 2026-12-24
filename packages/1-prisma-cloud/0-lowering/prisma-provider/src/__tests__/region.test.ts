/** What a deploy does to a live database, service or bucket whose declared region, project or state no longer fits it: Alchemy's real plan and apply with the real providers, against a fake platform. */
import { describe, expect, test } from 'bun:test';
import * as Provider from 'alchemy/Provider';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import * as Prisma from '../exports/index.ts';
import { fakePlatform } from '../testing/fake-platform.ts';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';

const PRISMA_REGION = {
  name: 'the environment variable PRISMA_REGION',
  withoutIt: 'Run the same command again without PRISMA_REGION.',
};

const setUp = (projectRegion: string | null = 'us-east-1') => {
  const platform = fakePlatform({ projectRegion });
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([Prisma.Database, Prisma.Connection, Prisma.App, Prisma.Bucket]),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Prisma.DatabaseProvider(),
        Prisma.ConnectionProvider(),
        Prisma.AppProvider(),
        Prisma.BucketProvider(),
      ).pipe(Layer.provide(Layer.succeed(Prisma.RegionSetting, PRISMA_REGION))),
    ),
    Layer.provideMerge(platform.api),
  );
  const stack = scratchStack({ providers, adopt: true }, 'region');
  const failure = async (program: Parameters<typeof stack.deploy>[0]) => {
    const exit = await runScratch(Effect.exit(stack.deploy(program)));
    if (Exit.isSuccess(exit)) throw new Error('expected the deploy to fail');
    return Cause.pretty(exit.cause);
  };
  return { platform, stack, failure };
};

type Region = Prisma.Types.PrismaDatabaseRegionId;

const database = (region: Region, branchId: string, project = 'proj_1') =>
  Prisma.Database('shop.db', {
    project,
    branchId,
    logicalId: 'shop.db',
    region,
  });

const databaseAndConnection = (region: Region, branchId: string) =>
  Effect.gen(function* () {
    const db = yield* database(region, branchId);
    const connection = yield* Prisma.Connection('shop.db.connection', {
      database: db,
      name: 'shop.db',
    });
    return { databaseId: db.databaseId, connectionId: connection.connectionId };
  });

describe.each([
  ['production', 'br_main'],
  ['a preview', 'br_preview'],
])('a database of %s', (_, branch) => {
  test('stops the deploy while planning when another region is set', async () => {
    const { platform, stack, failure } = setUp();
    await runScratch(stack.deploy(database('us-east-1', branch)));
    platform.writes.length = 0;
    const before = structuredClone(stack.stored);

    expect(await failure(database('eu-west-3', branch))).toContain(
      "The database 'shop.db' is in region 'us-east-1', but the environment variable PRISMA_REGION asks for 'eu-west-3'. A database can't move to another region, so the deploy stopped before it changed anything. Run the same command again without PRISMA_REGION.",
    );
    expect(platform.writes).toEqual([]);
    expect(Object.keys(stack.stored)).toEqual(Object.keys(before));
    expect(stack.stored[stack.name]?.[stack.stage]?.['shop.db']).toMatchObject({
      status: 'created',
      attr: { databaseId: 'db_1' },
    });
  });

  test('keeps its region when none is set and the project has another', async () => {
    const { platform, stack } = setUp('eu-west-3');
    await runScratch(stack.deploy(database('us-east-1', branch)));
    platform.writes.length = 0;

    expect(await runScratch(stack.deploy(database('inherit', branch)))).toMatchObject({
      databaseId: 'db_1',
      region: 'us-east-1',
    });
    expect(platform.writes).toEqual([]);
  });

  test("takes the project's region when it is created with none set", async () => {
    const { stack } = setUp('eu-west-3');
    expect(await runScratch(stack.deploy(database('inherit', branch)))).toMatchObject({
      region: 'eu-west-3',
    });
  });

  test('is created in us-east-1, and says so, when none is set and the project has none', async () => {
    const { platform, stack } = setUp(null);
    const warnings: unknown[] = [];
    const recorder = Logger.make(({ logLevel, message }) => {
      if (logLevel === 'Warn') warnings.push(message);
    });
    const deploy = () =>
      runScratch(
        stack.deploy(database('inherit', branch)).pipe(Effect.provide(Logger.layer([recorder]))),
      );

    expect(await deploy()).toMatchObject({ databaseId: 'db_1', region: 'us-east-1' });
    expect(String(warnings)).toContain(
      "The project has no region, so the database 'shop.db' is created in us-east-1 and can't move later. To use another region, deploy to a new project: prisma project create <name> --region <region>.",
    );

    platform.writes.length = 0;
    warnings.length = 0;
    expect(await deploy()).toMatchObject({ databaseId: 'db_1', region: 'us-east-1' });
    expect(platform.writes).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test.each([
    ['database', "its database 'shop.old' is in region 'eu-central-1'"],
    ['service', "its service 'shop.web' is in region 'eu-central-1'"],
  ])(
    'is not created without a region when a %s of the project is in another region',
    async (kind, reason) => {
      const { platform, stack, failure } = setUp(null);
      const existing = Effect.gen(function* () {
        if (kind === 'service') {
          yield* Prisma.App('shop.web', {
            project: 'proj_1',
            regionId: 'eu-central-1',
            logicalId: 'shop.web',
            displayName: 'shop.web',
          });
          return;
        }
        yield* Prisma.Database('shop.old', {
          project: 'proj_1',
          name: 'shop.old',
          logicalId: 'shop.old',
          region: 'eu-central-1',
        });
      });
      const both = Effect.gen(function* () {
        yield* existing;
        yield* database('inherit', branch);
      });
      await runScratch(stack.deploy(existing));
      platform.writes.length = 0;

      const text = await failure(both);

      expect(text).toContain(reason);
      expect(text).toContain('Set PRISMA_REGION where you deploy, or prismaCloud({ region })');
      expect(platform.writes).toEqual([]);
    },
  );

  test.each([null, 'us-east-1'])(
    'is created again in the region it had when it was deleted, none is set, and the project has region %s',
    async (projectRegion) => {
      const { platform, stack } = setUp(projectRegion);
      await runScratch(stack.deploy(database('eu-west-3', branch)));
      platform.databases.clear();

      expect(await runScratch(stack.deploy(database('inherit', branch)))).toMatchObject({
        databaseId: 'db_2',
        region: 'eu-west-3',
      });
    },
  );

  test("is not created when the region of the project's default database is unknown", async () => {
    const { platform, failure } = setUp(null);
    platform.databases.set('db_default', {
      id: 'db_default',
      name: 'default',
      projectId: 'proj_1',
      region: null,
      isDefault: true,
      branchId: 'br_main',
      logicalId: null,
    });

    expect(await failure(database('inherit', branch))).toContain(
      "the region of its default database 'db_default' is unknown",
    );
    expect(platform.writes).toEqual([]);
  });

  test.each([
    ['another region', 'eu-west-3', 'eu-west-3'],
    ['the same region', 'us-east-1', 'us-east-1'],
    ['no region', 'inherit', 'us-east-1'],
  ] as const)(
    'is created again, with its connection, when it was deleted and the deploy sets %s',
    async (_name, region, expected) => {
      const { platform, stack } = setUp();
      const first = await runScratch(stack.deploy(databaseAndConnection('us-east-1', branch)));
      platform.databases.clear();
      platform.connections.clear();

      const second = await runScratch(stack.deploy(databaseAndConnection(region, branch)));

      expect(second.databaseId).not.toBe(first.databaseId);
      expect(platform.databases.get(second.databaseId)?.region).toBe(expected);
      expect(platform.connections.get(second.connectionId)?.database.id).toBe(second.databaseId);
      expect([...platform.databases.keys()]).toEqual([second.databaseId]);
    },
  );
});

test('a service stops the deploy with the same text as a database', async () => {
  const { stack, failure } = setUp();
  const web = (regionId: 'us-east-1' | 'eu-west-3') =>
    Prisma.App('shop.web', { project: 'proj_1', regionId, logicalId: 'shop.web' });
  await runScratch(stack.deploy(web('us-east-1')));

  const text = await failure(web('eu-west-3'));

  expect(text).toContain(
    "The service 'shop.web' is in region 'us-east-1', but the environment variable PRISMA_REGION asks for 'eu-west-3'. A service can't move to another region, so the deploy stopped before it changed anything.",
  );
  expect(text).not.toContain('second App');
});

describe('a replacement that finds what it replaces', () => {
  const interrupted = (row: Record<string, unknown>, project: string) => ({
    ...row,
    status: 'replacing',
    instanceId: 'ffffffffffffffffffffffffffffffff',
    attr: undefined,
    props: { ...Object(row['props']), project },
    deleteFirst: false,
    old: row,
  });

  test('fails for a database, which stays', async () => {
    const { platform, stack, failure } = setUp();
    await runScratch(stack.deploy(database('us-east-1', 'br_main')));
    const rows = stack.stored[stack.name]?.[stack.stage] ?? {};
    rows['shop.db'] = interrupted({ ...rows['shop.db'] }, 'proj_1') as never;
    platform.writes.length = 0;

    expect(await failure(database('us-east-1', 'br_main'))).toContain(
      "would replace the Prisma database 'db_1' ('shop.db') with itself",
    );
    expect(platform.writes).toEqual([]);
    expect([...platform.databases.keys()]).toEqual(['db_1']);
  });

  test('fails for a bucket, which stays', async () => {
    const { platform, stack, failure } = setUp();
    const bucket = Prisma.Bucket('shop.files', {
      project: 'proj_1',
      name: 'shop.files',
      logicalId: 'shop.files',
    });
    await runScratch(stack.deploy(bucket));
    const rows = stack.stored[stack.name]?.[stack.stage] ?? {};
    rows['shop.files'] = interrupted({ ...rows['shop.files'] }, 'proj_1') as never;
    platform.writes.length = 0;

    expect(await failure(bucket)).toContain('with itself and then delete it');
    expect(platform.writes).toEqual([]);
    expect(platform.buckets.size).toBe(1);
  });
});

test('a database moved to another project is still replaced', async () => {
  const { platform, stack } = setUp();
  await runScratch(stack.deploy(database('us-east-1', 'br_main')));
  await runScratch(stack.deploy(database('us-east-1', 'br_main', 'proj_2')));

  expect([...platform.databases.values()].map(({ projectId }) => projectId)).toEqual(['proj_2']);
});
