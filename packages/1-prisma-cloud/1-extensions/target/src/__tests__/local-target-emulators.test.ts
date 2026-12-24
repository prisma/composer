import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { Contract } from '@internal/core';
import { dependency, Load, module, string } from '@internal/core';
import type { ContainerInstance } from '@internal/core/config';
import * as RealDevEmulators from '@internal/dev-emulators';
import * as RealLocalTarget from '@internal/local-target';
import { compute, rawPostgres } from '../exports/index.ts';
import { scopedFakes } from './scoped-fakes.ts';

const events: string[] = [];
let portChanges: {
  kind: 'service' | 'database';
  address: string;
  previous: number;
  given: number;
}[] = [];
let ensureFails = false;
let recordFails = false;
let databasesStartedEmpty: RealLocalTarget.DatabaseStartedEmpty[] = [];

const fake = scopedFakes();

mock.module('@internal/dev-emulators', () => ({
  ...RealDevEmulators,
  ensureDaemon: fake(RealDevEmulators.ensureDaemon, async (name: string) => {
    events.push(`daemon ${name}`);
    return { url: `http://127.0.0.1/${name}` };
  }),
}));

mock.module('@internal/local-target', () => ({
  ...RealLocalTarget,
  resolvePackageEntry: fake(RealLocalTarget.resolvePackageEntry, (specifier: string) => specifier),
  ensureAppInstances: fake(
    RealLocalTarget.ensureAppInstances,
    async (
      { app, environment, devDir }: { app: string; environment: string; devDir: string },
      nodes: readonly { address: string; kind: string }[],
    ) => {
      events.push(
        `ensure ${app} in ${environment} at ${devDir}: ${nodes.map((n) => `${n.kind} ${n.address}`).join(', ')}`,
      );
      if (ensureFails) throw new Error('the second database could not start');
      return { portChanges, databasesStartedEmpty };
    },
  ),
  recordSetAsideDataAnnounced: fake(
    RealLocalTarget.recordSetAsideDataAnnounced,
    async (_scope: unknown, databases: readonly RealLocalTarget.DatabaseStartedEmpty[]) => {
      if (recordFails) throw new Error('no space left on device');
      const told = databases.every(({ data }) =>
        data.every(({ path }) => logged.some((line) => line.includes(path))),
      );
      events.push(
        `announced ${databases.map((d) => d.address).join(', ')}${told ? '' : ' too early'}`,
      );
    },
  ),
  stopAppInstances: fake(RealLocalTarget.stopAppInstances, async ({ app }: { app: string }) => {
    events.push(`stop ${app}`);
    return [];
  }),
}));

const { runDevEmulators } = await import('../local-target/emulators.ts');

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};

const quotesContract: Contract<'rpc', Record<never, never>> = {
  kind: 'rpc',
  __cmp: {},
  satisfies: () => true,
};

const rpcDep = () =>
  dependency({
    type: 'rpc',
    connection: { params: { url: string() }, hydrate: (v) => v },
  });

const container: ContainerInstance = {
  input: { appName: 'my-app', environment: 'dev' },
  serialize: () => 'x',
};

const logged: string[] = [];
const consoleLog = spyOn(console, 'log').mockImplementation((line: unknown) => {
  logged.push(String(line));
});

beforeEach(() => {
  events.length = 0;
  logged.length = 0;
  portChanges = [];
  ensureFails = false;
  recordFails = false;
  databasesStartedEmpty = [];
});

afterEach(() => {
  consoleLog.mockClear();
});

test('ensures the getting-started services in dependency order once the compute emulator is up', async () => {
  const graph = Load(
    module('my-app', ({ provision }) => {
      const quotes = provision(
        compute({ name: 'quotes', deps: {}, build, expose: { rpc: quotesContract } }),
      );
      provision(compute({ name: 'gateway', deps: { quotes: rpcDep() }, build }), {
        deps: { quotes: quotes.rpc },
      });
    }),
  );

  await runDevEmulators({ graph, container, devDir: '/dev/null/unused' });

  expect(events).toEqual([
    'daemon compute',
    'ensure my-app in dev at /dev/null/unused: service my-app.quotes, service my-app.gateway',
  ]);
});

test('ensures services and databases in declaration order when nothing orders them, after starting their emulators', async () => {
  const graph = Load(
    module('my-app', ({ provision }) => {
      provision(compute({ name: 'web', deps: {}, build }));
      provision(rawPostgres({ name: 'db' }), { id: 'db' });
      provision(compute({ name: 'admin', deps: {}, build }));
    }),
  );

  await runDevEmulators({ graph, container, devDir: '/dev/null/unused' });

  expect(events).toEqual([
    'daemon compute',
    'daemon postgres',
    'ensure my-app in dev at /dev/null/unused: service my-app.web, database my-app.db, service my-app.admin',
  ]);
});

test('prints one line for each service that could not get its remembered port back', async () => {
  portChanges = [
    { kind: 'service', address: 'gateway', previous: 3001, given: 3004 },
    { kind: 'database', address: 'db', previous: 51300, given: 51301 },
  ];
  const graph = Load(
    module('my-app', ({ provision }) => {
      provision(compute({ name: 'gateway', deps: {}, build }));
    }),
  );

  await runDevEmulators({ graph, container, devDir: '/dev/null/unused' });

  expect(logged.filter((line) => line.includes('port'))).toEqual([
    '[dev] service "gateway" now uses port 3004: its previous port 3001 is in use',
    '[dev] database "db" now uses port 51301: its previous port 51300 is in use',
  ]);
});

test('says which database starts empty after a PostgreSQL upgrade and where its old data is, then records that it did', async () => {
  databasesStartedEmpty = [
    { address: 'my-app.db', data: [{ path: '/data/db.pg17.bak', postgresVersion: '17' }] },
  ];
  const graph = Load(
    module('my-app', ({ provision }) => {
      provision(rawPostgres({ name: 'db' }), { id: 'db' });
    }),
  );

  await runDevEmulators({ graph, container, devDir: '/dev/null/unused' });

  expect(logged.at(-1)).toBe(
    '[dev] the local database "my-app.db" starts empty: the local Postgres has a new version, which can\'t read data from PostgreSQL 17. Add your local data again if you need it. The old data is in /data/db.pg17.bak',
  );
  expect(events.at(-1)).toBe('announced my-app.db');
});

test('a start whose record of the message cannot be saved still succeeds and leaves the app running', async () => {
  recordFails = true;
  databasesStartedEmpty = [
    { address: 'my-app.db', data: [{ path: '/data/db.pg17.bak', postgresVersion: '17' }] },
  ];
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  const graph = Load(
    module('my-app', ({ provision }) => {
      provision(rawPostgres({ name: 'db' }), { id: 'db' });
    }),
  );
  try {
    await runDevEmulators({ graph, container, devDir: '/dev/null/unused' });

    expect(String(warn.mock.calls[0]?.[0])).toContain('no space left on device');
    expect(events).not.toContain('stop my-app');
  } finally {
    warn.mockRestore();
  }
});

test("ensures the instances in the container's environment and stops nothing else", async () => {
  const graph = Load(
    module('my-app', ({ provision }) => {
      provision(compute({ name: 'web', deps: {}, build }));
    }),
  );
  const inTest: ContainerInstance = {
    input: { appName: 'my-app', environment: 'test' },
    serialize: () => 'x',
  };

  await runDevEmulators({ graph, container: inTest, devDir: '/project/.prisma-composer/dev/test' });

  expect(events).toEqual([
    'daemon compute',
    'ensure my-app in test at /project/.prisma-composer/dev/test: service my-app.web',
  ]);
  expect(logged.filter((line) => line.includes('stopped'))).toEqual([]);
});

test('a failure ensuring the instances stops what the run started, then reports the failure', async () => {
  ensureFails = true;
  const graph = Load(
    module('my-app', ({ provision }) => {
      provision(rawPostgres({ name: 'one' }), { id: 'one' });
      provision(rawPostgres({ name: 'two' }), { id: 'two' });
    }),
  );

  await expect(runDevEmulators({ graph, container, devDir: '/dev/null/unused' })).rejects.toThrow(
    'the second database could not start',
  );
  expect(events.slice(-2)).toEqual([
    'ensure my-app in dev at /dev/null/unused: database my-app.one, database my-app.two',
    'stop my-app',
  ]);
});
