import * as Retry from '@distilled.cloud/prisma/Retry';
import { isResolved } from 'alchemy/Diff';
import * as Provider from 'alchemy/Provider';
import { Resource } from 'alchemy/Resource';
import * as Effect from 'effect/Effect';
import { isGeneratedPhysicalConnectionName } from './Connection.ts';
import { physicalInstanceName } from './internal/EnvName.ts';
import { isInputObject } from './internal/Refs.ts';
import {
  createServiceConnection,
  deleteServiceConnection,
  listServiceConnections,
  type ServiceConnectionRecord,
} from './internal/ServiceConnections.ts';
import type { Providers } from './Providers.ts';

export interface ServiceConnectionProps {
  /** ID of the Service that uses the database. */
  service: string;
  /** ID of the database. */
  database: string;
  /** Start of the Connection's name. The resource's instance ID is added to it. */
  name: string;
  /** The Service's variables that hold a connection string, and which one each holds. */
  variables: readonly { readonly key: string; readonly endpoint: 'direct' | 'pooled' }[];
}

export interface ServiceConnection
  extends Resource<
    'Prisma.ServiceConnection',
    ServiceConnectionProps,
    {
      /** Prisma connection ID. */
      connectionId: string;
      /** Connection display name. */
      connectionName: string;
      /** ID of the Service that uses the database. */
      serviceId: string;
      /** ID of the database. */
      databaseId: string;
    },
    never,
    Providers
  > {}

/**
 * A database connection that belongs to one Service and fills variables of that Service.
 *
 * It never starts a deployment: a new deployment of the Service receives the variables, and one
 * that already runs keeps the values it started with. It holds no connection string, because the
 * platform fills the variables itself.
 *
 * It takes over a variable the Service already has, unless a Connection somebody else made fills
 * it. Any change replaces the Connection, and the old one keeps its key until the end of the
 * deploy, so a running deployment is not cut off.
 */
export const ServiceConnection = Resource<ServiceConnection>('Prisma.ServiceConnection');

const connects = (
  connection: ServiceConnectionRecord,
  { database, variables }: Pick<ServiceConnectionProps, 'database' | 'variables'>,
) =>
  connection.database.id === database &&
  connection.variables.length === variables.length &&
  variables.every(({ key, endpoint }) =>
    connection.variables.some((filled) => filled.key === key && filled.endpoint === endpoint),
  );

export const ServiceConnectionProvider = () =>
  Provider.effect(
    ServiceConnection,
    Effect.succeed({
      stables: ['connectionId' as const],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, output }) {
        if (!isInputObject(news) || output === undefined) return undefined;
        if (!isResolved(news) || news.service !== output.serviceId) {
          return { action: 'replace' } as const;
        }
        const connections = yield* listServiceConnections({ serviceId: output.serviceId });
        const current = connections.find(({ id }) => id === output.connectionId);
        return current !== undefined && connects(current, news)
          ? ({ action: 'noop' } as const)
          : ({ action: 'replace' } as const);
      }),
      reconcile: Effect.fn(function* ({ instanceId, news }) {
        const connectionName = physicalInstanceName(news.name, instanceId);
        const attributesOf = ({ id }: ServiceConnectionRecord) => ({
          connectionId: id,
          connectionName,
          serviceId: news.service,
          databaseId: news.database,
        });

        const connections = yield* listServiceConnections({ serviceId: news.service });
        const earlier = connections.find(({ name }) => name === connectionName);
        if (earlier !== undefined) {
          if (connects(earlier, news)) return attributesOf(earlier);
          yield* deleteServiceConnection(earlier.id);
        }
        const replaceConnectionIds = connections
          .filter(
            (connection) =>
              connection !== earlier &&
              isGeneratedPhysicalConnectionName(connection.name, news.name) &&
              connection.variables.some(({ key }) => news.variables.some((v) => v.key === key)),
          )
          .map(({ id }) => id);
        const created = yield* createServiceConnection({
          databaseId: news.database,
          serviceId: news.service,
          name: connectionName,
          variables: news.variables,
          replaceVariables: true,
          ...(replaceConnectionIds.length > 0 ? { replaceConnectionIds } : {}),
          redeploy: false,
        }).pipe(Retry.none);
        return attributesOf(created.data);
      }),
      delete: ({ output }) => deleteServiceConnection(output.connectionId),
    }),
  );
