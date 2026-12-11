import type { LowerContext } from '@internal/core/deploy';
import { migrateCommandFolder, type ProjectRegion } from '@internal/lowering';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { handOverConnection, MigrateCommand } from '../migrate-command-resource.ts';
import { resourceId } from '../resource-ids.ts';
import { type Declared, once, postgresDatabase } from './declared-resources.ts';

const migrations: Declared<Output.Output<unknown> | undefined> = new WeakMap();

/**
 * The `migrate` command of the `raw-postgres` database at `address`, declared once per lowering
 * once the database is warm. `undefined` when the database has none.
 */
export function databaseMigration(
  { application, graph, opts }: Pick<LowerContext, 'application' | 'graph' | 'opts'>,
  region: ProjectRegion | undefined,
  address: string,
  node: { readonly props: Readonly<Record<string, unknown>> },
): Effect.Effect<Output.Output<unknown> | undefined, unknown, unknown> {
  const { migrate } = node.props;
  if (migrate === undefined) return Effect.succeed(undefined);
  return once(
    migrations,
    application,
    address,
    Effect.gen(function* () {
      if (typeof migrate !== 'string') {
        throw new Error(`${address}: its migrate command must be text after Load.`);
      }
      if (migrate.trim().length === 0) {
        throw new Error(
          `${address}: its migrate command resolved to blank text. Return the command that migrates the database.`,
        );
      }
      const cwd = migrateCommandFolder(address, node.props, opts?.configDirectory);
      const database = yield* postgresDatabase({
        address,
        app: graph.root.id,
        application,
        region,
      });
      const id = resourceId(address, 'migrate');
      const connection = Output.map(
        Output.all(database.url, database.pooledUrl()),
        ([url, pooled]) =>
          handOverConnection(id, { DATABASE_URL: url, DATABASE_URL_POOLED: pooled }),
      );
      const migration = yield* MigrateCommand(id, { address, command: migrate, cwd, connection });
      return Output.of(migration);
    }),
  );
}
