import { blindCast } from '@internal/foundation/casts';
import { data, page } from '@internal/prisma-provider/testing';

interface FilledVariable {
  readonly key: string;
  readonly endpoint: 'direct' | 'pooled';
}

export interface FakeConnection {
  readonly id: string;
  readonly name: string;
  readonly database: { readonly id: string };
  readonly service: { readonly id: string; readonly name: string };
  variables: readonly FilledVariable[];
}

const refused = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

/** The connection string a variable gets, which only the platform knows. */
export const connectionStringOf = (databaseId: string, endpoint: 'direct' | 'pooled') =>
  `postgres://key@${databaseId}/${endpoint}`;

/**
 * The Management API's Connections between Services and databases, with its rules for who may
 * change a variable. `stored` holds the variables of each service, by service ID.
 */
export function fakeServiceConnections(
  stored: Map<string, Map<string, string>>,
  events: string[] = [],
) {
  const connections = new Map<string, FakeConnection>();
  let created = 0;

  /** Takes `keys` from the Connections that fill them, or refuses when one of those is not in `replaceConnectionIds`. */
  const takeVariables = (
    serviceId: string,
    keys: readonly string[],
    replaceConnectionIds: unknown,
  ): Response | undefined => {
    const filling = [...connections.values()].filter(
      ({ service, variables }) =>
        service.id === serviceId && variables.some(({ key }) => keys.includes(key)),
    );
    const replaceable: readonly unknown[] = Array.isArray(replaceConnectionIds)
      ? replaceConnectionIds
      : [];
    const other = filling.find(({ id }) => !replaceable.includes(id));
    if (other !== undefined) {
      return refused(409, 'variable-key-taken', `The Connection ${other.name} fills the variable.`);
    }
    for (const connection of filling) {
      connection.variables = connection.variables.filter(({ key }) => !keys.includes(key));
    }
    return undefined;
  };

  const respond = (
    method: string,
    url: URL,
    sent: Record<string, unknown>,
  ): Response | undefined => {
    if (method === 'GET' && url.pathname === '/v1/connections') {
      const serviceId = url.searchParams.get('serviceId');
      const databaseId = url.searchParams.get('databaseId');
      return page(
        [...connections.values()].filter(
          ({ service, database }) =>
            (serviceId === null || service.id === serviceId) &&
            (databaseId === null || database.id === databaseId),
        ),
      );
    }
    if (method === 'POST' && url.pathname === '/v1/connections') {
      const { databaseId, serviceId, name, variables, replaceVariables, redeploy } = blindCast<
        {
          databaseId: string;
          serviceId: string;
          name: string;
          variables: readonly FilledVariable[];
          replaceVariables: boolean;
          redeploy: boolean;
        },
        'the body createServiceConnection sends'
      >(sent);
      if (redeploy) return refused(400, 'unexpected', 'Composer deploys the Service itself.');
      const keys = variables.map(({ key }) => key);
      const taken = takeVariables(serviceId, keys, sent['replaceConnectionIds']);
      if (taken !== undefined) return taken;
      const onService = stored.get(serviceId) ?? new Map<string, string>();
      if (!replaceVariables && keys.some((key) => onService.has(key))) {
        return refused(409, 'variable-key-taken', 'The Service already has the variable.');
      }
      for (const { key, endpoint } of variables) {
        onService.set(key, connectionStringOf(databaseId, endpoint));
      }
      stored.set(serviceId, onService);
      created += 1;
      const connection: FakeConnection = {
        id: `con_${created}`,
        name,
        database: { id: databaseId },
        service: { id: serviceId, name: 'service' },
        variables,
      };
      connections.set(connection.id, connection);
      events.push(`connect:${databaseId}`);
      return data({ ...connection, connectionString: connectionStringOf(databaseId, 'direct') });
    }
    const connectionId = url.pathname.match(/^\/v1\/connections\/([^/]+)$/)?.[1];
    if (connectionId !== undefined && method === 'DELETE') {
      const connection = connections.get(connectionId);
      if (connection === undefined) {
        return refused(404, 'not-found', 'The Connection does not exist.');
      }
      if (url.searchParams.get('redeploy') !== 'false') {
        return refused(400, 'unexpected', 'Composer deploys the Service itself.');
      }
      for (const { key } of connection.variables) stored.get(connection.service.id)?.delete(key);
      connections.delete(connection.id);
      events.push(`disconnect:${connection.database.id}`);
      return new Response(null, { status: 204 });
    }
    return undefined;
  };

  return { connections, takeVariables, respond };
}
