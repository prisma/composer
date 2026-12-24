import * as Effect from 'effect/Effect';
import { type ApiRequest, data, fakeManagementApi, page } from './fake-management-api.ts';

const CREATED_AT = '2026-12-01T00:00:00.000Z';

interface FakeDatabase {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly region: string;
  readonly isDefault?: boolean;
  readonly branchId: string;
  readonly logicalId: string | null;
}

type Row = Record<string, unknown>;

interface Identified {
  readonly id?: unknown;
  readonly projectId?: unknown;
  readonly project?: unknown;
  readonly branchId?: unknown;
  readonly logicalId?: unknown;
}

const ref = (collection: string, id: string) => ({
  id,
  url: `https://api.prisma.test/v1/${collection}/${id}`,
  name: id,
});

const recordOf = (value: unknown): Row =>
  typeof value === 'object' && value !== null ? { ...value } : {};

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

const refusal = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

const connectionOf = (id: string, name: string, databaseId: string) => ({
  ...ref('connections', id),
  type: 'connection',
  name,
  createdAt: CREATED_AT,
  kind: 'postgres',
  database: { ...ref('databases', databaseId) },
  endpoints: {
    direct: {
      connectionString: `postgres://user:pw@${databaseId}.prisma.test:5432/postgres`,
      host: `${databaseId}.prisma.test`,
      user: 'user',
      password: 'pw',
    },
  },
});

const databaseWith = (
  region: string | null,
  { id, name, projectId, isDefault = false, branchId, logicalId }: FakeDatabase,
) => ({
  ...ref('databases', id),
  type: 'database',
  name,
  status: 'ready',
  createdAt: CREATED_AT,
  isDefault,
  defaultConnectionId: `${id}_default`,
  connections: [connectionOf(`${id}_default`, 'default', id)],
  project: ref('projects', projectId),
  region: region === null ? null : { id: region, name: region },
  source: { type: 'empty' },
  branchId,
  logicalId,
});

const branchOf = (projectId: string, id: string) => ({
  ...ref('branches', id),
  type: 'branch',
  gitName: id === 'br_main' ? 'main' : id,
  isDefault: id === 'br_main',
  role: id === 'br_main' ? 'production' : 'preview',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  project: ref('projects', projectId),
});

/**
 * A fake platform with databases, connections, services and buckets, for the tests of what a
 * deploy does to them. Like the real one, it holds a logical ID once per branch.
 */
export const fakePlatform = (options: { readonly projectRegion: string | null }) => {
  const databases = new Map<string, FakeDatabase>();
  const connections = new Map<string, ReturnType<typeof connectionOf>>();
  const services = new Map<string, Row>();
  const buckets = new Map<string, Row>();
  const writes: string[] = [];
  const refuse = { databaseCreates: false, databaseDeletes: false };
  const unknown = { region: false };
  let created = 0;

  const databaseOf = (database: FakeDatabase) =>
    databaseWith(unknown.region ? null : database.region, database);

  const projectOf = (row: Identified) => row.projectId ?? recordOf(row.project)['id'];
  const heldElsewhere = (rows: Iterable<Identified>, row: Identified) =>
    text(row.logicalId) !== undefined &&
    [...rows].some(
      (other) =>
        other.id !== row.id &&
        projectOf(other) === projectOf(row) &&
        other.branchId === row.branchId &&
        other.logicalId === row.logicalId,
    );
  const taken = () => refusal(409, 'conflict', 'logicalId is already used on this branch');

  const onDatabases = (method: string, id: string, query: URLSearchParams, body: Row) => {
    if (id === '' && method === 'GET') {
      return page(
        [...databases.values()]
          .filter(
            (database) =>
              database.projectId === (query.get('projectId') ?? database.projectId) &&
              database.branchId === (query.get('branchId') ?? database.branchId) &&
              database.logicalId === (query.get('logicalId') ?? database.logicalId),
          )
          .map(databaseOf),
      );
    }
    if (method === 'POST') {
      if (refuse.databaseCreates) return refusal(422, 'validation', 'the create was refused');
      const database: FakeDatabase = {
        id: `db_${++created}`,
        name: String(body['name']),
        projectId: String(body['projectId']),
        region: String(body['region']),
        branchId: text(body['branchId']) ?? 'br_main',
        logicalId: text(body['logicalId']) ?? null,
      };
      if (heldElsewhere(databases.values(), database)) return taken();
      databases.set(database.id, database);
      return data(databaseOf(database));
    }
    const database = databases.get(id);
    if (database === undefined) return refusal(404, 'resource-not-found', `no database ${id}`);
    if (method === 'GET') return data(databaseOf(database));
    if (method === 'PATCH') {
      const patched: FakeDatabase = {
        ...database,
        name: text(body['name']) ?? database.name,
        branchId: text(body['branchId']) ?? database.branchId,
        logicalId: 'logicalId' in body ? (text(body['logicalId']) ?? null) : database.logicalId,
      };
      if (heldElsewhere(databases.values(), patched)) return taken();
      databases.set(id, patched);
      return data(databaseOf(patched));
    }
    if (refuse.databaseDeletes) return refusal(409, 'conflict', 'this token deletes no data');
    databases.delete(id);
    for (const connection of connections.values()) {
      if (connection.database.id === id) connections.delete(connection.id);
    }
    return new Response(null, { status: 204 });
  };

  const onConnections = (method: string, id: string, query: URLSearchParams, body: Row) => {
    if (id === '' && method === 'GET') {
      const databaseId = query.get('databaseId');
      return page([...connections.values()].filter(({ database }) => database.id === databaseId));
    }
    if (method === 'POST') {
      const databaseId = String(body['databaseId']);
      if (!databases.has(databaseId)) return refusal(404, 'resource-not-found', 'no database');
      const connection = connectionOf(`conn_${++created}`, String(body['name']), databaseId);
      connections.set(connection.id, connection);
      return data(connection);
    }
    const connection = connections.get(id);
    if (connection === undefined) return refusal(404, 'resource-not-found', `no ${id}`);
    if (method === 'GET') return data(connection);
    connections.delete(id);
    return new Response(null, { status: 204 });
  };

  const onRows = (
    rows: Map<string, Row>,
    make: (id: string, body: Row) => Row,
    method: string,
    id: string,
    query: URLSearchParams,
    body: Row,
  ) => {
    if (id === '' && method === 'GET') {
      return page(
        [...rows.values()].filter(
          (row) =>
            row['logicalId'] === (query.get('logicalId') ?? row['logicalId']) &&
            row['branchId'] === (query.get('branchId') ?? row['branchId']),
        ),
      );
    }
    if (method === 'POST') {
      const row = make(`${rows === services ? 'svc' : 'bucket'}_${++created}`, body);
      if (heldElsewhere(rows.values(), row)) return taken();
      rows.set(String(row['id']), row);
      return data(row);
    }
    const row = rows.get(id);
    if (row === undefined) return refusal(404, 'resource-not-found', `no ${id}`);
    if (method === 'DELETE') {
      rows.delete(id);
      return new Response(null, { status: 204 });
    }
    return data(row);
  };

  const respond = ({ method, path, body: sent }: ApiRequest): Response => {
    const url = new URL(path, 'https://api.prisma.test');
    const [, , collection = '', id = '', action] = url.pathname.split('/');
    const query = url.searchParams;
    const body = recordOf(sent);
    if (method !== 'GET') writes.push(`${method} ${url.pathname}`);
    if (collection === 'projects') {
      if (action === 'branches') return page([branchOf(id, 'br_main'), branchOf(id, 'br_preview')]);
      if (action === 'databases') {
        return onDatabases('GET', '', new URLSearchParams({ projectId: id }), body);
      }
      return data({
        ...ref('projects', id),
        type: 'project',
        createdAt: CREATED_AT,
        defaultRegion: options.projectRegion,
        workspace: ref('workspaces', 'ws_1'),
      });
    }
    if (collection === 'databases' && action === 'connections') {
      return onConnections(method, '', new URLSearchParams({ databaseId: id }), {
        ...body,
        databaseId: id,
      });
    }
    if (collection === 'databases') return onDatabases(method, id, query, body);
    if (collection === 'connections') return onConnections(method, id, query, body);
    if (collection === 'services') {
      const makeService = (serviceId: string, request: Row) => ({
        ...ref('services', serviceId),
        type: 'app',
        name: request['displayName'],
        region: {
          id: request['regionId'] ?? options.projectRegion,
          name: 'region',
        },
        projectId: request['projectId'],
        branchId: request['branchId'],
        latestDeploymentId: null,
        appEndpointDomain: `https://${serviceId}.prisma.build`,
        createdAt: CREATED_AT,
        logicalId: request['logicalId'] ?? null,
      });
      return onRows(services, makeService, method, id, query, body);
    }
    if (collection === 'buckets') {
      const makeBucket = (bucketId: string, request: Row) => ({
        ...ref('buckets', bucketId),
        type: 'bucket',
        name: request['name'],
        project: ref('projects', String(request['projectId'])),
        branchId: request['branchId'] ?? 'br_main',
        createdAt: CREATED_AT,
        logicalId: request['logicalId'] ?? null,
      });
      return onRows(buckets, makeBucket, method, id, query, body);
    }
    return refusal(400, 'unhandled', `${method} ${path}`);
  };

  return {
    api: fakeManagementApi((request) => Effect.sync(() => respond(request))),
    databases,
    connections,
    services,
    buckets,
    /** Every request that was not a read, as `METHOD path`. */
    writes,
    refuse,
    /** While `region` is set, databases answer without theirs, as when the API can't look it up. */
    unknown,
  };
};
