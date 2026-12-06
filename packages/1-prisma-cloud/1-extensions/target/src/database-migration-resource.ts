/**
 * The `DatabaseMigration` Alchemy resource: a `raw-postgres` database's `migrate` command, run on
 * the deploying machine. Like `OrmMigration`, its diff asks for an update on every deploy and
 * every dev converge, and every Deployment of the lowering waits for it.
 *
 * Alchemy writes a resource's props to its state as they are, `Redacted` values included, so the
 * connection strings never enter the props: the lowering hands them over in this process and the
 * props carry only the key they are kept under.
 */
import { toProviderError } from '@internal/core/deploy';
import { runMigration } from '@internal/lowering/compute';
import { Resource } from 'alchemy';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';

export interface DatabaseMigrationProps {
  /** The database's address, which a failure names. */
  readonly address: string;
  readonly command: string;
  /** The folder the command runs in, relative to `configDirectory`. */
  readonly dir: string;
  /** The absolute folder of prisma.config.ts. */
  readonly configDirectory: string;
  /** The key `handOverConnection` kept the connection strings under. */
  readonly connection: string;
}

export type DatabaseMigration = Resource<
  'PrismaCloud.DatabaseMigration',
  DatabaseMigrationProps,
  Record<never, never>
>;

/** The `DatabaseMigration` resource constructor — `yield* DatabaseMigration(id, props)` in the lowering. */
export const DatabaseMigration = Resource<DatabaseMigration>('PrismaCloud.DatabaseMigration');

const handedOver = new Map<string, Readonly<Record<string, string>>>();

/**
 * Keeps `connection` in this process for the migration `id` to run with, and returns the key its
 * props carry in their place. The key is the same on every evaluation: Alchemy reconciles a
 * resource again while its props keep changing.
 */
export function handOverConnection(
  id: string,
  connection: Readonly<Record<string, string>>,
): string {
  handedOver.set(id, connection);
  return id;
}

function connectionFor(key: string, address: string): Readonly<Record<string, string>> {
  const connection = handedOver.get(key);
  if (connection === undefined) {
    throw new Error(
      `the migration of "${address}" has no connection strings: they are handed over in the process that lowers the app, and this is a different one.`,
    );
  }
  return connection;
}

export function databaseMigrationProviderService(): Provider.ProviderService<DatabaseMigration> {
  return {
    list: () => Effect.succeed([]),
    diff: () => Effect.succeed({ action: 'update' as const }),
    reconcile: ({ news }) =>
      Effect.tryPromise({
        try: () =>
          runMigration({
            address: news.address,
            command: news.command,
            dir: news.dir,
            configDirectory: news.configDirectory,
            connection: connectionFor(news.connection, news.address),
          }),
        catch: toProviderError,
      }).pipe(Effect.as({})),
    delete: () => Effect.void,
  };
}

/** The `DatabaseMigration` provider layer, for deploys and for local dev. */
export const DatabaseMigrationProvider = () =>
  Provider.effect(DatabaseMigration, Effect.succeed(databaseMigrationProviderService()));
