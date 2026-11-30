/**
 * `postgres()` is the `postgres` kind's single entry, overloaded: a
 * resource end takes `{ name, contract }`; a dependency end hydrates to a
 * binding that carries the connection and builds typed clients over it
 * lazily (ADR-0022, ADR-0040, ADR-0055). No runtime schema check.
 */

import type { Contract, DependencyEnd, ResourceNode, ServiceNode, Value } from '@internal/core';
import { dependency, freezeNode, isValue, ResourceNodeBase, string } from '@internal/core';
import type { SqlStorage } from '@prisma/orm-postgres/family-contract/types';
import ormPostgresRuntime, {
  type PostgresClient,
  type PostgresBinding as PostgresConnection,
  type PostgresOptionsBase,
} from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import pg from 'pg';
import { targetRefProblem } from './orm-target-ref.ts';
import { normalizeSslMode, retryingConnect } from './pg-connection.ts';
import { type RequiredPackHead, requiredPackHeadOf } from './required-pack-head.ts';

export type { RequiredPackHead } from './required-pack-head.ts';
export { requiredPackHead, requiredPackHeadOf } from './required-pack-head.ts';

/**
 * Any Prisma ORM contract this primitive can carry — the bound both
 * authoring modes (TS no-emit `defineContract()`, or PSL/emitted
 * `contract.d.ts`) satisfy.
 */
export type AnyOrmContract = import('@prisma/orm-postgres/contract/types').Contract<SqlStorage>;

/**
 * The comparison payload behind a `postgres` Contract. `_contract` is a
 * type-only anchor so plain assignability between two `OrmCmp`s means the
 * branded `storageHash` literals match. `requiredPackHead` is the pack-head
 * claim a `requiredPackHead()` contract carries instead of a contract value.
 */
export interface OrmCmp<C extends AnyOrmContract = AnyOrmContract> {
  readonly contractJson: unknown;
  readonly requiredPackHead?: RequiredPackHead;
  readonly _contract?: C;
}

/** The `postgres` kind: a Contract whose `Cmp` is `OrmCmp`. */
export type PostgresContract<C extends AnyOrmContract = AnyOrmContract> = Contract<
  'postgres',
  OrmCmp<C>
>;

/** Recovers the emitted contract type `C` a `postgres` Contract carries. */
export type OrmContractOf<Ct> = Ct extends PostgresContract<infer C> ? C : never;

/** The typed Prisma ORM client, reachable as `binding.client` on a `postgres(contract)` dependency. */
export type Client<Ct> = PostgresClient<OrmContractOf<Ct>>;

export type { PostgresConnection };

/**
 * The Prisma ORM client options an app passes to `binding.clientWith()`:
 * the runtime's own options, less `poolOptions`, because the pool is the
 * binding's.
 */
export type PostgresClientOptions = Omit<PostgresOptionsBase, 'poolOptions'>;

/**
 * The binding a consumer's `postgres(contract)` dependency hydrates to
 * (ADR-0040, ADR-0055). All three clients share one connection pool.
 */
export interface PostgresBinding<Ct> {
  /** The raw connection string. */
  readonly url: string;
  /** The pool, as the Prisma ORM runtime's `binding` option, for an app that builds its own client. */
  readonly connection: PostgresConnection;
  /** The typed client with default options, built on first access. */
  readonly client: Client<Ct>;
  /** A new typed client with the app's options, such as `extensions` or `middleware`. */
  clientWith(options: PostgresClientOptions): Client<Ct>;
}

/** A target ref: a ref name or `@contract`, or a value that resolves to one at deploy. */
export type TargetRef = string | Value<string>;

/** A `postgres` resource node's props, which Load resolves. */
export interface PostgresProps {
  readonly [key: string]: TargetRef;
  /** The ref name (`migrations/app/refs/<name>.json`) or `@contract` every deploy migrates the database to — see `postgres`. */
  readonly targetRef: TargetRef;
}

/**
 * The `postgres` resource node: a core Resource node plus `config`, the
 * `prisma.config.ts` path the deploy-only migration lowering loads to
 * find the migrations directory — the app build never imports it.
 */
export class PostgresResourceNode<
  C extends PostgresContract = PostgresContract,
> extends ResourceNodeBase<C, Record<never, never>, PostgresProps> {
  readonly config: string;

  constructor(def: { name: string; contract: C; config: string; targetRef: TargetRef }) {
    if (!isValue(def.targetRef)) {
      const problem = targetRefProblem(def.targetRef);
      if (problem !== undefined)
        throw new Error(`postgres(${JSON.stringify(def.name)}): ${problem}`);
    }
    super({
      name: def.name,
      extension: '@prisma/composer-prisma-cloud',
      provides: def.contract,
      props: { targetRef: def.targetRef },
    });
    this.config = def.config;
    freezeNode(this);
  }
}

/** Narrows `ctx.node` to a `postgres` resource node so the deploy lowering reads `config` without a bare cast. Structural, never `instanceof`. */
export function isPostgresResourceNode(
  node: ServiceNode | ResourceNode,
): node is PostgresResourceNode {
  return (
    node.kind === 'resource' &&
    node.type === 'postgres' &&
    'config' in node &&
    typeof node.config === 'string'
  );
}

/**
 * Wraps a resolved Prisma ORM contract value into the framework's
 * `postgres` Contract kind. Two overloads: TS-authored (`C` inferred) vs.
 * emitted JSON (`C` passed explicitly, e.g. `dataContract<Contract>(contractJson)`).
 */
export function dataContract<const C extends AnyOrmContract>(contract: C): PostgresContract<C>;
export function dataContract<C extends AnyOrmContract>(contractJson: unknown): PostgresContract<C>;
export function dataContract(contract: unknown): unknown {
  const value: PostgresContract = {
    kind: 'postgres',
    __cmp: { contractJson: contract },
    satisfies: (required) => {
      // A required pack head is wireable to ANY pn database: whether the
      // wired resource's config actually lists the pack at the required head
      // is enforced by the deploy preflight, not here — the authoring-side
      // contract value cannot see the resource's prisma.config.ts.
      if (requiredPackHeadOf(required) !== undefined) return true;
      const requiredHash = storageHashOf(required);
      return requiredHash !== undefined && requiredHash === storageHashOf(value);
    },
  };
  return Object.freeze(value);
}

/**
 * `{ name, contract, config, targetRef }` — the resource identity a module
 * provisions. `config` is the deploy-only `prisma.config.ts` path.
 * `targetRef` is what every deploy migrates the database to: the name of a
 * ref in `migrations/app/refs/`, or `@contract` for the contract this commit
 * emits. It may be a value resolved at deploy, such as one computed from the
 * environment's name.
 */
export function postgres<C extends PostgresContract>(opts: {
  name: string;
  contract: C;
  config: string;
  targetRef: TargetRef;
}): PostgresResourceNode<C>;
/**
 * `postgres(contract)` — a service's dependency on a Prisma-ORM-typed
 * Postgres. Its binding carries the raw connection URL, the connection
 * pool, and typed Prisma ORM clients built lazily over that pool
 * (ADR-0040, ADR-0055).
 */
export function postgres<C extends PostgresContract>(
  contract: C,
): DependencyEnd<PostgresBinding<C>, C>;
export function postgres(
  arg:
    | { name: string; contract: PostgresContract; config: string; targetRef: TargetRef }
    | PostgresContract,
): unknown {
  if (!isPostgresContract(arg)) return new PostgresResourceNode(arg);
  const contract = arg;
  return dependency({
    type: 'postgres',
    connection: {
      params: { url: string() },
      hydrate: ({ url }) => bindLazyClient(contract, url),
    },
    required: contract,
  });
}

function isPostgresContract(value: unknown): value is PostgresContract {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'postgres' &&
    '__cmp' in value &&
    'satisfies' in value
  );
}

/**
 * The hydrated binding: `url` as delivered; the pool and the clients built
 * on first access. Construction stays out of hydrate because the runtime
 * validates the contract eagerly — deferring it keeps a bad contract from
 * poisoning `load()` and spares URL-only consumers the cost (ADR-0040).
 */
function bindLazyClient<C extends PostgresContract>(contract: C, url: string): PostgresBinding<C> {
  let connection: PostgresConnection | undefined;
  let client: Client<C> | undefined;
  const binding: PostgresBinding<C> = Object.freeze({
    url,
    get connection(): PostgresConnection {
      // Explicit binding, NOT `pg: pool`: the bare form sniffs the pool with
      // `instanceof`, which breaks whenever a bundle carries two copies of pg
      // (the pool from one, the runtime's Pool class from the other).
      connection ??= { kind: 'pgPool', pool: resilientPool(url) };
      return connection;
    },
    get client(): Client<C> {
      client ??= binding.clientWith({});
      return client;
    },
    clientWith: (options: PostgresClientOptions): Client<C> =>
      buildClient(contract, binding.connection, options),
  });
  return binding;
}

/**
 * Builds a typed Prisma ORM client over the binding's pool, which rides out
 * a transient cold-start (FT-5226). We pass our own `pg.Pool` rather than a
 * bare `url`: the runtime's bare-`url` connect is a one-shot that fails
 * permanently, but a pool connects lazily on first query, so a bounded retry there suffices.
 * The runtime never closes a pool it was handed, so clients can share it.
 */
function buildClient<C extends PostgresContract>(
  contract: C,
  connection: PostgresConnection,
  options: PostgresClientOptions,
): Client<C> {
  return ormPostgresRuntime({
    ...options,
    contract: contractFromJson<OrmContractOf<C>>(contract.__cmp.contractJson),
    binding: connection,
  });
}

/**
 * A `pg.Pool` whose connection acquisition retries a transient cold-start
 * (bounded ~1 min). Only `pool.connect()` is wrapped — a real query error
 * still surfaces at once from `client.query()`.
 */
function resilientPool(url: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString: normalizeSslMode(url),
    connectionTimeoutMillis: 20_000,
    // Prisma Postgres closes idle direct connections well under 30s
    // (FT-5219). Discard idle clients first, or the first query after an
    // idle spell grabs a dead socket and fails with "Connection terminated
    // unexpectedly" — a 500, since it surfaces at query() time where
    // retryTransientConnect (which wraps only connect()) can't help.
    idleTimeoutMillis: 5_000,
  });
  // The server closing an idle pooled client emits an async 'error' on the
  // pool; unhandled, that crashes the process. Log it — the pool already
  // discards the dead client and reconnects on the next acquire.
  pool.on('error', (err) => console.error('pg pool idle client error', err));
  const acquire = pool.connect.bind(pool);
  pool.connect = retryingConnect(() => acquire());
  return pool;
}

/** Reads `__cmp.contractJson.storage.storageHash` off a `postgres` Contract, defensively — `__cmp` is opaque to core, so nothing guarantees its shape without a runtime check. */
function storageHashOf(contract: Contract<'postgres', unknown> | undefined): string | undefined {
  if (contract === undefined) return undefined;
  const cmp = contract.__cmp;
  if (typeof cmp !== 'object' || cmp === null || !('contractJson' in cmp)) return undefined;
  const contractJson = cmp.contractJson;
  if (typeof contractJson !== 'object' || contractJson === null || !('storage' in contractJson)) {
    return undefined;
  }
  const storage = contractJson.storage;
  if (typeof storage !== 'object' || storage === null || !('storageHash' in storage))
    return undefined;
  const hash = storage.storageHash;
  return typeof hash === 'string' ? hash : undefined;
}
