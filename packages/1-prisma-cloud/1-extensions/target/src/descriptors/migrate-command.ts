import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LowerContext } from '@internal/core/deploy';
import type { ProjectRegion } from '@internal/lowering';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { handOverConnection, MigrateCommand } from '../migrate-command-resource.ts';
import { resourceId } from '../resource-ids.ts';
import { type Declared, once, postgresDatabase } from './declared-resources.ts';

const migrations: Declared<Output.Output<unknown> | undefined> = new WeakMap();

/** The folder a `migrate` command runs in: `dir` against its authoring module, or against prisma.config.ts for a template database, which has none (ADR-0004). */
function commandFolder(
  address: string,
  props: Readonly<Record<string, unknown>>,
  configDirectory: string | undefined,
): string {
  const { dir, module } = props;
  if (
    (dir !== undefined && typeof dir !== 'string') ||
    (module !== undefined && typeof module !== 'string')
  ) {
    throw new Error(`${address}: its migrate folder and module must be text after Load.`);
  }
  if (module !== undefined) return path.resolve(path.dirname(fileURLToPath(module)), dir ?? '.');
  if (configDirectory === undefined) {
    throw new Error(
      `${address}: its migrate command runs in a folder relative to prisma.config.ts, but this deploy was not given the folder of prisma.config.ts.`,
    );
  }
  return path.resolve(configDirectory, dir ?? '.');
}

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
      const cwd = commandFolder(address, node.props, opts?.configDirectory);
      const database = yield* postgresDatabase({
        address,
        app: graph.root.id,
        application,
        region,
      });
      const id = resourceId(address, 'migrate');
      const connection = Output.map(Output.all(database.url, database.pooledUrl), ([url, pooled]) =>
        handOverConnection(id, {
          DATABASE_URL: url,
          ...(pooled !== undefined ? { DATABASE_URL_POOLED: pooled } : {}),
        }),
      );
      const migration = yield* MigrateCommand(id, { address, command: migrate, cwd, connection });
      return Output.of(migration);
    }),
  );
}
