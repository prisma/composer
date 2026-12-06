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

/** How a database is migrated: a command the deploy runs, and the folder it runs in. */
export interface RawPostgresMigration {
  /**
   * A command `prisma deploy` runs on the deploying machine after the database exists and before
   * any Service's new Version, on every deploy and whenever `prisma dev` converges. It gets the
   * shell's environment with the database's connection strings over it, as `DATABASE_URL` and
   * `DATABASE_URL_POOLED`. It must be safe to repeat. When it fails, the deploy stops and the
   * running Versions keep serving. A value computed with `resolve()` is resolved at deploy.
   */
  readonly migrate?: string | Value<string>;
  /** The folder `migrate` runs in, relative to the folder of prisma.config.ts. Defaults to that folder. */
  readonly dir?: string;
}

/** A `raw-postgres` node's props, which Load resolves. */
export type RawPostgresProps = {
  readonly migrate?: string | Value<string>;
  readonly dir?: string;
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
    return '`dir` must name the folder `migrate` runs in, relative to prisma.config.ts.';
  }
  if (dir !== undefined && migrate === undefined) {
    return '`dir` is the folder `migrate` runs in, and there is no `migrate`.';
  }
  return undefined;
}

/**
 * The one Postgres factory; the argument shape picks the role.
 *
 * `{ name, migrate?, dir? }` — the resource identity a module provisions: the
 * ONE place the database exists, providing `rawPostgresContract`. Return type
 * declared explicitly so nothing widens.
 */
export function rawPostgres(
  opts: { name: string } & RawPostgresMigration,
): ResourceNode<typeof rawPostgresContract, Record<never, never>, RawPostgresProps>;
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
  opts?: { name: string } & RawPostgresMigration,
):
  | ResourceNode<typeof rawPostgresContract, Record<never, never>, RawPostgresProps>
  | DependencyEnd<RawPostgresConfig, typeof rawPostgresContract> {
  if (opts?.name !== undefined) {
    const problem = rawPostgresMigrationProblem(opts);
    if (problem !== undefined)
      throw new Error(`rawPostgres(${JSON.stringify(opts.name)}): ${problem}`);
    const { migrate, dir } = opts;
    return resource({
      name: opts.name,
      extension: '@prisma/composer-prisma-cloud',
      provides: rawPostgresContract,
      props: {
        ...(migrate !== undefined ? { migrate } : {}),
        ...(dir !== undefined ? { dir } : {}),
      },
    });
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
