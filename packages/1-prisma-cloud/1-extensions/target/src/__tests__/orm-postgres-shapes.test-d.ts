/**
 * `postgres()`'s two shapes, and storageHash-exact wiring compatibility.
 * `{ name, contract }` is the provisionable identity; `postgres(contract)` is
 * the dependency, whose binding is `{ url, connection, client, clientWith }`
 * (ADR-0040, ADR-0055). The
 * `WidgetContract`/`GadgetContract` types come from real `orm-postgres
 * contract emit` output (`fixtures/{widget,gadget}-contract/emitted/contract.d.ts`)
 * — the branded `storageHash` literal each carries is the lever under test.
 *
 * Type-only (vitest `--typecheck`, never executed). Positive cases assert
 * the returned role and the binding via `expectTypeOf`; the wiring reject
 * case keeps a `// @ts-expect-error`.
 */
import type { BuildAdapter, DependencyEnd, Hydrated, ModuleBuilder } from '@internal/core';
import { service } from '@internal/core';
import type {
  PostgresBinding as OrmBinding,
  PostgresOptionsBase,
} from '@prisma/orm-postgres/runtime';
import { expectTypeOf, test } from 'vitest';
import {
  type Client,
  dataContract,
  type PostgresBinding,
  type PostgresClientOptions,
  type PostgresContract,
  type PostgresResourceNode,
  postgres,
} from '../exports/orm.ts';
import { rawPostgres } from '../raw-postgres.ts';
import type { Contract as GadgetContract } from './fixtures/gadget-contract/emitted/contract.d.ts';
import type { Contract as WidgetContract } from './fixtures/widget-contract/emitted/contract.d.ts';

declare const widgetJson: WidgetContract;
declare const widgetJsonAgain: WidgetContract;
declare const gadgetJson: GadgetContract;

const widget = dataContract(widgetJson);
// A second, independently-wrapped value carrying the SAME emitted contract
// type — proves the lever is the type (storageHash), not object identity.
const widgetAgain = dataContract(widgetJsonAgain);
const gadget = dataContract(gadgetJson);

test('dataContract wraps an emitted contract into the orm-postgres kind', () => {
  expectTypeOf(widget).toEqualTypeOf<PostgresContract<WidgetContract>>();
});

test('{ name, contract, config } yields the resource node carrying the config path', () => {
  const identity = postgres({
    targetRef: '@contract',
    name: 'db',
    contract: widget,
    config: './prisma.config.ts',
  });
  expectTypeOf(identity).toEqualTypeOf<PostgresResourceNode<typeof widget>>();
  // The config path rides on the node as a string field, sibling to provides.
  expectTypeOf(identity.config).toEqualTypeOf<string>();
});

test('postgres(contract) yields the dependency requiring that contract; its binding is { url, connection, client, clientWith }', () => {
  const dep = postgres(widget);
  expectTypeOf(dep).toEqualTypeOf<DependencyEnd<PostgresBinding<typeof widget>, typeof widget>>();
  // The binding load() hands the app: the raw URL plus the Prisma ORM client
  // typed by the contract (ADR-0040).
  expectTypeOf<Hydrated<typeof dep>>().toEqualTypeOf<PostgresBinding<typeof widget>>();
  expectTypeOf<Hydrated<typeof dep>['url']>().toEqualTypeOf<string>();
  expectTypeOf<Hydrated<typeof dep>['client']>().toEqualTypeOf<Client<typeof widget>>();
  expectTypeOf<Hydrated<typeof dep>['connection']>().toEqualTypeOf<OrmBinding>();
  expectTypeOf<ReturnType<Hydrated<typeof dep>['clientWith']>>().toEqualTypeOf<
    Client<typeof widget>
  >();
});

declare const pgvectorRuntime: NonNullable<PostgresOptionsBase['extensions']>[number];
declare const binding: PostgresBinding<typeof widget>;

test('clientWith takes the runtime options, less poolOptions', () => {
  expectTypeOf<PostgresClientOptions>().toEqualTypeOf<Omit<PostgresOptionsBase, 'poolOptions'>>();
  binding.clientWith({ extensions: [pgvectorRuntime] });
  // @ts-expect-error an extension is a runtime descriptor, not a pack name
  binding.clientWith({ extensions: ['pgvector'] });
  // @ts-expect-error the pool belongs to the binding
  binding.clientWith({ poolOptions: { idleTimeoutMillis: 1 } });
});

test('postgres() takes no options at either end', () => {
  // @ts-expect-error client options go to binding.clientWith, not the declaration
  postgres(widget, { extensions: [pgvectorRuntime] });
  const identity = {
    name: 'db',
    contract: widget,
    config: './prisma.config.ts',
    targetRef: '@contract',
  };
  // @ts-expect-error the resource end takes one argument
  postgres(identity, { extensions: [] });
});

const build: BuildAdapter = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};

const consumer = service({
  name: 'test-service',
  extension: 'test/pack',
  type: 'fake/compute',
  inputs: { db: postgres(widget) },
  params: {},
  build,
});

declare const h: ModuleBuilder;

const widgetRef = h.provision(
  postgres({ targetRef: '@contract', name: 'db', contract: widget, config: './prisma.config.ts' }),
  { id: 'db1' },
);
const widgetAgainRef = h.provision(
  postgres({
    targetRef: '@contract',
    name: 'db',
    contract: widgetAgain,
    config: './prisma.config.ts',
  }),
  { id: 'db2' },
);
const gadgetRef = h.provision(
  postgres({ targetRef: '@contract', name: 'db', contract: gadget, config: './prisma.config.ts' }),
  { id: 'db3' },
);

test('a resource providing the SAME emitted contract (same storageHash) satisfies the dependency slot', () => {
  expectTypeOf(h.provision).toBeCallableWith(consumer, { id: 'c1', deps: { db: widgetRef } });
  // A different wrap of the identical emitted contract type also satisfies —
  // the lever is the type (storageHash), not which `dataContract()` call built it.
  expectTypeOf(h.provision).toBeCallableWith(consumer, { id: 'c2', deps: { db: widgetAgainRef } });
});

test('a resource providing a DIFFERENT emitted contract (different storageHash) is a type error', () => {
  // @ts-expect-error different storageHash — not assignable to the widget-requiring slot
  h.provision(consumer, { id: 'c3', deps: { db: gadgetRef } });
});

const barePostgresRef = h.provision(rawPostgres({ name: 'db4' }), { id: 'db4' });

test('a resource of a different protocol kind entirely (bare postgresContract) is a type error', () => {
  // @ts-expect-error postgresContract's kind is "postgres", not "postgres"
  h.provision(consumer, { id: 'c4', deps: { db: barePostgresRef } });
});
