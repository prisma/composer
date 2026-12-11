/** The `MigrateCommand` Alchemy resource: a `raw-postgres` database's `migrate` command, run on every deploy and every dev converge. */
import { toProviderError } from '@internal/core/deploy';
import { runMigrateCommand } from '@internal/lowering';
import { Resource } from 'alchemy';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';

export interface MigrateCommandProps {
  /** The database's address, which a failure names. */
  readonly address: string;
  readonly command: string;
  /** The absolute folder the command runs in. */
  readonly cwd: string;
  /** The key `handOverConnection` kept the connection strings under. */
  readonly connection: string;
}

export type MigrateCommand = Resource<
  'PrismaCloud.MigrateCommand',
  MigrateCommandProps,
  Record<never, never>
>;

export const MigrateCommand = Resource<MigrateCommand>('PrismaCloud.MigrateCommand');

interface Connection {
  readonly DATABASE_URL: string;
  readonly DATABASE_URL_POOLED: string;
}

const handedOver = new Map<string, Connection>();

/** Its props carry this key, never the connection strings, because Alchemy stores props in deploy state. */
export function handOverConnection(id: string, connection: Connection): string {
  handedOver.set(id, connection);
  return id;
}

function connectionFor(key: string, address: string): Connection {
  const connection = handedOver.get(key);
  if (connection === undefined) {
    throw new Error(
      `the migrate command of "${address}" has no connection strings: they are handed over in the process that lowers the app, and this is a different one.`,
    );
  }
  return connection;
}

export function migrateCommandProviderService(): Provider.ProviderService<MigrateCommand> {
  return {
    list: () => Effect.succeed([]),
    // Always an update: only the command can tell whether anything is pending.
    diff: () => Effect.succeed({ action: 'update' as const }),
    reconcile: ({ news }) =>
      Effect.callback<Record<never, never>, Provider.ProviderError>((resume, signal) => {
        const run = Promise.resolve()
          .then(() =>
            runMigrateCommand({
              address: news.address,
              command: news.command,
              cwd: news.cwd,
              connection: connectionFor(news.connection, news.address),
              signal,
            }),
          )
          .then(
            () => resume(Effect.succeed({})),
            (error: unknown) => resume(Effect.suspend(() => Effect.fail(toProviderError(error)))),
          );
        // A cancelled update waits for the command's processes to end, so the deploy lease outlives them.
        return Effect.promise(() => run);
      }),
    delete: () => Effect.void,
  };
}

export const MigrateCommandProvider = () =>
  Provider.effect(MigrateCommand, Effect.succeed(migrateCommandProviderService()));
