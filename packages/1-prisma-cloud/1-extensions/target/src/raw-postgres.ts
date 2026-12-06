import type { Contract, DependencyEnd, ResourceNode, Value } from '@internal/core';
import { dependency, isValue, resource, string } from '@internal/core';

export interface RawPostgresConfig {
  readonly url: string;
}

/**
 * The contract a Postgres provides — and the contract its consumers require.
 * `satisfies` compares KIND, not identity: an extension module can be duplicated
 * across a workspace (same rationale as the Symbol.for node brand), and every
 * duplicate's contract must still satisfy. `__cmp` is the connection config a
 * postgres offers; core never inspects it.
 */
export const rawPostgresContract: Contract<'raw-postgres', RawPostgresConfig> = Object.freeze({
  kind: 'raw-postgres',
  __cmp: { url: '' },
  satisfies: (required: Contract<'raw-postgres', unknown>) => required.kind === 'raw-postgres',
});

/** How a database is migrated. */
export interface RawPostgresMigration {
  /** Runs before any Service's new Version, with this database as `DATABASE_URL`; must be safe to repeat. */
  readonly migrate?: string | Value<string>;
  /** The folder `migrate` runs in, relative to `module`. */
  readonly dir?: string;
}

/** A `raw-postgres` node's props, which Load resolves. `module` is absent for a template database, whose `dir` is relative to prisma.config.ts. */
export type RawPostgresProps = {
  readonly migrate?: string | Value<string>;
  readonly dir?: string;
  readonly module?: string;
};

/** Why `migration` cannot migrate a database, or `undefined` when it can. */
export function rawPostgresMigrationProblem(migration: RawPostgresMigration): string | undefined {
  const { migrate, dir } = migration;
  if (
    migrate !== undefined &&
    !isValue(migrate) &&
    (typeof migrate !== 'string' || migrate.trim().length === 0)
  ) {
    return '`migrate` must be the command that migrates the database, or a value that resolves to one.';
  }
  if (dir !== undefined && (typeof dir !== 'string' || dir.length === 0)) {
    return '`dir` must name the folder `migrate` runs in.';
  }
  if (dir !== undefined && migrate === undefined) {
    return '`dir` is the folder `migrate` runs in, and there is no `migrate`.';
  }
  return undefined;
}

type RawPostgresNode = ResourceNode<
  typeof rawPostgresContract,
  Record<never, never>,
  RawPostgresProps
>;

/** The `raw-postgres` node, for `rawPostgres()` and for a template database. */
export function rawPostgresNode(
  name: string,
  { migrate, dir, module }: RawPostgresProps,
): RawPostgresNode {
  return resource({
    name,
    extension: '@prisma/composer-prisma-cloud',
    provides: rawPostgresContract,
    props: {
      ...(migrate !== undefined ? { migrate } : {}),
      ...(dir !== undefined ? { dir } : {}),
      ...(module !== undefined ? { module } : {}),
    },
  });
}

/**
 * The one Postgres factory; the argument shape picks the role.
 *
 * `{ name }` — the resource identity a module provisions: the ONE place the
 * database exists, providing `rawPostgresContract`. With `migrate`, `module`
 * is the authoring module (`import.meta.url`), which `dir` is relative to.
 */
export function rawPostgres(
  opts:
    | { readonly name: string }
    | ({ readonly name: string; readonly module: string } & RawPostgresMigration),
): RawPostgresNode;
/**
 * `rawPostgres()` — a service's dependency on a Postgres. Its binding (what
 * `load()` returns) is the typed connection config `RawPostgresConfig` itself —
 * the most-derived thing the contract alone can construct. The app builds its
 * own client from `{ url }` with its own driver, in app code (ADR-0015):
 * `const sql = new SQL({ url: db.url })`. No driver choice lives in the
 * declaration.
 */
export function rawPostgres(): DependencyEnd<RawPostgresConfig, typeof rawPostgresContract>;
export function rawPostgres(
  opts?: { readonly name: string; readonly module?: string } & RawPostgresMigration,
): RawPostgresNode | DependencyEnd<RawPostgresConfig, typeof rawPostgresContract> {
  if (opts?.name !== undefined) {
    const where = `rawPostgres(${JSON.stringify(opts.name)})`;
    const problem = rawPostgresMigrationProblem(opts);
    if (problem !== undefined) throw new Error(`${where}: ${problem}`);
    if (opts.migrate !== undefined && typeof opts.module !== 'string') {
      throw new Error(
        `${where}: \`migrate\` needs \`module: import.meta.url\`, the module its folder is relative to.`,
      );
    }
    return rawPostgresNode(opts.name, opts);
  }
  return dependency({
    type: 'raw-postgres',
    connection: {
      params: { url: string() },
      // The binding IS the typed config: hydrate is the identity on its values
      // ({ url: string } = RawPostgresConfig). The app constructs its own client.
      hydrate: (v): RawPostgresConfig => v,
    },
    required: rawPostgresContract,
  });
}
