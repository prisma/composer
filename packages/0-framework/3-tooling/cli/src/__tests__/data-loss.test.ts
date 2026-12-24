/**
 * What the converge asks between Alchemy's plan and its apply, for behaviour of a target's
 * resources that Prisma Cloud's don't have, and for what happens while somebody thinks. The real
 * converge, plan, apply and lowering, with an in-memory state store and fake resource types.
 */
import { expect, test } from 'bun:test';
import { type Contract, module, resource } from '@internal/core';
import type { ExtensionDescriptor, PrismaAppConfig, StoredResource } from '@internal/core/config';
import { lower } from '@internal/core/deploy';
import * as Provider from 'alchemy/Provider';
import { Resource } from 'alchemy/Resource';
import * as State from 'alchemy/State';
import { InMemoryService } from 'alchemy/State/InMemoryState';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { convergeInProcess, type DataLoss } from '../converge-in-process.ts';

interface StoreProps {
  readonly size: number;
  readonly password?: string | Redacted.Redacted<string>;
}
type Store = Resource<'Test.Store', StoreProps, { storeId: string; address: string }>;
const Store = Resource<Store>('Test.Store', { aliases: ['Test.OldStore'] });
type Cache = Resource<'Test.Cache', object, { storeId: string }>;
const Cache = Resource<Cache>('Test.Cache');
const cacheProvider = Provider.effect(
  Cache,
  Effect.succeed({
    list: () => Effect.succeed([]),
    read: ({ output }) => Effect.succeed(output),
    reconcile: () => Effect.die('no app declares a cache'),
    delete: () => Effect.void,
  }),
);

const contract: Contract<'fake/store', unknown> = Object.freeze({
  kind: 'fake/store',
  __cmp: {},
  satisfies: (required: Contract<'fake/store', unknown>) => required.kind === 'fake/store',
});

type Rows = Record<string, Record<string, unknown>>;

/** An app `shop` with stores, each found again by its address, as a target with fixed names would. */
function environment(options: { readonly deleteFirst?: boolean } = {}) {
  const platform = new Map<string, { address: string; size: number }>();
  const writes: string[] = [];
  const stored: NonNullable<Parameters<typeof InMemoryService>[0]> = {};
  let created = 0;
  let released = 0;
  let leaseLost = false;

  const at = (address: string) => [...platform].find(([, store]) => store.address === address)?.[0];
  const provider = Provider.effect(
    Store,
    Effect.succeed({
      list: () => Effect.succeed([]),
      read: ({ fqn, output }) =>
        Effect.sync(() => {
          const storeId = output === undefined ? at(fqn) : output.storeId;
          return storeId !== undefined && platform.has(storeId)
            ? { storeId, address: fqn }
            : undefined;
        }),
      diff: ({ olds, news }) =>
        Effect.succeed(
          (news as StoreProps).size === olds.size
            ? undefined
            : { action: 'replace' as const, deleteFirst: options.deleteFirst === true },
        ),
      reconcile: ({ fqn, news }) =>
        Effect.sync(() => {
          const storeId = at(fqn) ?? `store_${++created}`;
          writes.push(`write ${storeId}`);
          platform.set(storeId, { address: fqn, size: news.size });
          return { storeId, address: fqn };
        }),
      delete: ({ output }) =>
        Effect.sync(() => {
          writes.push(`delete ${output.storeId}`);
          platform.delete(output.storeId);
        }),
    }),
  );

  async function deploy(
    stores: Readonly<Record<string, StoreProps>>,
    approve: (losses: readonly DataLoss[]) => Promise<void> = async () => {},
    signal?: AbortSignal,
  ) {
    const asked: DataLoss[][] = [];
    const store = {
      kind: 'store',
      identify: ({ id, attributes }: StoredResource) => ({
        address: id,
        platformId: String(attributes['storeId']),
      }),
    };
    const extension: ExtensionDescriptor = {
      id: 'test/pack',
      nodes: {
        'fake/store': Object.assign(
          ({ address }: { readonly address: string }) =>
            Effect.gen(function* () {
              yield* Store(address, stores[address.split('.')[1] ?? ''] as StoreProps);
              return { outputs: {}, entities: [] };
            }),
          { kind: 'resource' as const },
        ),
      },
      providers: () => Layer.merge(provider, cacheProvider) as never,
      dataResources: {
        'Test.Store': store,
        'Test.Cache': store,
      },
    };
    const state = Layer.effect(
      State.State,
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            released += 1;
          }),
        );
        const service = yield* InMemoryService(stored);
        const refusing =
          <Args extends unknown[], A, E>(run: (...args: Args) => Effect.Effect<A, E>) =>
          (...args: Args) =>
            Effect.suspend(() =>
              leaseLost
                ? Effect.fail(new State.StateStoreError({ message: 'The lease is gone.' }) as E)
                : run(...args),
            );
        return Effect.succeed({
          ...service,
          list: refusing(service.list),
          get: refusing(service.get),
          set: refusing(service.set),
          getReplacedResources: refusing(service.getReplacedResources),
        } as State.StateService);
      }),
    );
    const config: PrismaAppConfig = {
      extensions: [extension],
      state: { extension: 'test/pack', create: () => state as never },
    };
    const app = module('shop', {}, ({ provision }) => {
      for (const id of Object.keys(stores)) {
        provision(resource({ name: id, extension: 'test/pack', provides: contract }), { id });
      }
      return {};
    });
    const outcome = await convergeInProcess({
      operation: 'deploy',
      stack: lower(app, config, {
        name: 'shop',
        bundles: {},
        containers: new Map(),
        preflightPayloads: new Map(),
      }),
      stage: 'test',
      cwd: process.cwd(),
      env: {},
      output: () => {},
      signal,
      dataLoss: {
        app: 'shop',
        resources: extension.dataResources ?? {},
        approve: async (losses) => {
          asked.push([...losses]);
          await approve(losses);
        },
      },
    });
    return { outcome, asked };
  }

  return {
    platform,
    writes,
    deploy,
    rows: () => (stored['shop']?.['test'] ?? {}) as unknown as Rows,
    released: () => released,
    loseLease: () => {
      leaseLost = true;
    },
  };
}

const replacedStore = {
  address: 'shop.files',
  kind: 'store',
  platformId: 'store_1',
  cause: { kind: 'replaced', changes: [{ name: 'size', from: '1', to: '2' }] },
} as const;

test('a replacement that deletes the old one first asks, and an approved one makes a new one', async () => {
  const { platform, deploy } = environment({ deleteFirst: true });
  await deploy({ files: { size: 1 } });

  const { outcome, asked } = await deploy({ files: { size: 2 } });

  expect(asked).toEqual([[replacedStore]]);
  expect(outcome).toEqual({ kind: 'applied' });
  expect([...platform.keys()]).toEqual(['store_2']);
});

test('a replacement that would find the old one and then delete it is refused, with the setting that changed', async () => {
  const { platform, writes, deploy } = environment();
  await deploy({ files: { size: 1 } });
  writes.length = 0;

  const { outcome, asked } = await deploy({ files: { size: 2 } });

  expect(outcome).toEqual({
    kind: 'data-at-risk',
    resources: [{ ...replacedStore, row: 'shop.files' }],
  });
  expect(asked).toEqual([]);
  expect(writes).toEqual([]);
  expect([...platform.keys()]).toEqual(['store_1']);
});

test('a row under an older name of the type is asked about', async () => {
  const { deploy, rows } = environment();
  await deploy({ files: { size: 1 }, other: { size: 1 } });
  Object.assign(rows()['shop.files'] ?? {}, { resourceType: 'Test.OldStore' });

  const { asked } = await deploy({ other: { size: 1 } });

  expect(asked[0]?.map(({ platformId }) => platformId)).toEqual(['store_1']);
});

test('two types with one word and one ID are two resources', async () => {
  const { deploy, rows } = environment();
  await deploy({ files: { size: 1 }, other: { size: 1 } });
  rows()['shop.cache'] = {
    ...rows()['shop.files'],
    fqn: 'shop.cache',
    logicalId: 'shop.cache',
    instanceId: 'cache',
    resourceType: 'Test.Cache',
  };

  const { asked } = await deploy({ other: { size: 1 } });

  expect(asked[0]?.map(({ address, platformId }) => [address, platformId]).sort()).toEqual([
    ['shop.cache', 'store_1'],
    ['shop.files', 'store_1'],
  ]);
});

test('a changed setting is shown with its values, unless it is Redacted', async () => {
  const { deploy } = environment({ deleteFirst: true });
  await deploy({ files: { size: 1, password: Redacted.make('old-secret') } });

  const { asked } = await deploy({ files: { size: 2, password: Redacted.make('new-secret') } });

  expect(asked).toEqual([[replacedStore]]);
});

test('a lease lost while somebody thinks stops the deploy before it writes to the platform', async () => {
  const env = environment();
  await env.deploy({ files: { size: 1 }, half: { size: 1 } });
  const half = env.rows()['shop.half'];
  Object.assign(half ?? {}, { status: 'creating', attr: undefined });
  env.writes.length = 0;

  const { outcome, asked } = await env.deploy({ half: { size: 1 } }, async () => env.loseLease());

  expect(asked[0]).toHaveLength(1);
  expect(outcome.kind).toBe('failed');
  expect(env.writes).toEqual([]);
});

test('stopping the deploy while the question is open interrupts it and releases the state', async () => {
  const { writes, deploy, released } = environment();
  await deploy({ files: { size: 1 }, other: { size: 1 } });
  writes.length = 0;
  const controller = new AbortController();

  const { outcome, asked } = await deploy(
    { other: { size: 1 } },
    () => {
      controller.abort();
      return new Promise(() => {});
    },
    controller.signal,
  );

  expect(asked[0]).toHaveLength(1);
  expect(outcome).toEqual({ kind: 'interrupted' });
  expect(writes).toEqual([]);
  expect(released()).toBe(2);
});
