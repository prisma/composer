/**
 * The Management API requests that connect a Service to a database, which the generated client does
 * not have. Delete each one once `@distilled.cloud/prisma` can send its fields.
 */
import * as API from '@distilled.cloud/core/api';
import * as S from '@distilled.cloud/core/schema-lite-typed';
import { PrismaProtocol, T } from '@distilled.cloud/prisma';
import { PrismaServiceErrors } from '@distilled.cloud/prisma/Errors';
import {
  BadRequest,
  Conflict,
  NotFound,
  UnprocessableEntity,
} from '@distilled.cloud/prisma/management';
import * as Retry from '@distilled.cloud/prisma/Retry';
import * as Effect from 'effect/Effect';
import { PrismaPaginationError } from './Pagination.ts';

const TELEMETRY = { system: 'prisma-api', prefix: 'Prisma', service: 'Prisma', labels: 'prisma' };

const ServiceConnectionVariable = S.Struct({
  key: S.String,
  endpoint: S.Literals(['direct', 'pooled']),
});

/** What the API reports of a Connection. The connection strings of a create are left out, so they never reach deploy state. */
const ServiceConnectionRecord = S.Struct({
  id: S.String,
  name: S.String,
  database: S.Struct({ id: S.String }),
  service: S.NullOr(S.Struct({ id: S.String, name: S.String })),
  variables: S.Array(ServiceConnectionVariable),
});
export type ServiceConnectionRecord = typeof ServiceConnectionRecord.Type;

const getServiceConnections = API.make(() => ({
  input: S.Struct({
    cursor: S.optional(S.String.pipe(T.Query())),
    databaseId: S.optional(S.String.pipe(T.Query())),
    serviceId: S.optional(S.String.pipe(T.Query())),
  }).pipe(T.Http({ method: 'GET', uri: '/v1/connections', code: 200 })),
  output: S.Struct({
    data: S.Array(ServiceConnectionRecord),
    pagination: S.Struct({ nextCursor: S.NullOr(S.String), hasMore: S.Boolean }),
  }),
  errors: [BadRequest, UnprocessableEntity],
  serviceErrors: PrismaServiceErrors,
  protocol: PrismaProtocol,
  retry: Retry.Retry,
  telemetry: TELEMETRY,
  span: 'GetServiceConnections',
}));

/** Every Connection of a Service, or of a database. */
export const listServiceConnections = (
  filter: { readonly serviceId: string } | { readonly databaseId: string },
) =>
  Effect.gen(function* () {
    const connections: ServiceConnectionRecord[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = yield* getServiceConnections(
        cursor === undefined ? filter : { ...filter, cursor },
      );
      connections.push(...page.data);
      if (!page.pagination.hasMore) return connections;
      if (page.pagination.nextCursor === null) {
        return yield* new PrismaPaginationError({
          message:
            'Invalid Prisma Management API pagination response from getConnections: hasMore was true without a non-empty nextCursor',
        });
      }
      cursor = page.pagination.nextCursor;
    }
  });

/** Connects a Service to a database and fills the variables, without a new deployment. */
export const createServiceConnection = API.make(() => ({
  input: S.Struct({
    databaseId: S.String,
    serviceId: S.String,
    name: S.String,
    variables: S.Array(ServiceConnectionVariable),
    replaceVariables: S.Boolean,
    replaceConnectionIds: S.optional(S.Array(S.String)),
    redeploy: S.Boolean,
  }).pipe(T.Http({ method: 'POST', uri: '/v1/connections', code: 200 })),
  output: S.Struct({ data: ServiceConnectionRecord }),
  errors: [BadRequest, Conflict, NotFound, UnprocessableEntity],
  serviceErrors: PrismaServiceErrors,
  protocol: PrismaProtocol,
  retry: Retry.Retry,
  telemetry: TELEMETRY,
  span: 'CreateServiceConnection',
}));

const deleteConnection = API.make(() => ({
  input: S.Struct({
    id: S.String.pipe(T.Label()),
    redeploy: S.String.pipe(T.Query()),
  }).pipe(T.Http({ method: 'DELETE', uri: '/v1/connections/{id}', code: 200 })),
  output: S.Struct({}),
  errors: [BadRequest, NotFound, UnprocessableEntity],
  serviceErrors: PrismaServiceErrors,
  protocol: PrismaProtocol,
  retry: Retry.Retry,
  telemetry: TELEMETRY,
  span: 'DeleteServiceConnection',
}));

/** Deletes a Connection and the variables it fills, without a new deployment. One that is gone already counts as deleted. */
export const deleteServiceConnection = (id: string) =>
  deleteConnection({ id, redeploy: 'false' }).pipe(
    Effect.catchTag('NotFound', () => Effect.void),
    Effect.asVoid,
  );

/** The generated request, plus `replaceConnectionIds`. */
export const createServiceDeployment = API.make(() => ({
  input: S.Struct({
    serviceId: S.String.pipe(T.Label()),
    portMapping: S.optional(S.Struct({ http: S.optional(S.NullOr(S.Number)) })),
    skipCodeUpload: S.optional(S.Boolean),
    variables: S.optional(S.Record(S.String, S.NullOr(S.String))),
    replaceConnectionIds: S.optional(S.Array(S.String)),
  }).pipe(T.Http({ method: 'POST', uri: '/v1/services/{serviceId}/deployments', code: 200 })),
  output: S.Struct({
    data: S.Struct({
      id: S.String,
      foundryVersionId: S.String,
      uploadUrl: S.NullOr(S.String),
    }),
  }),
  errors: [BadRequest, NotFound, Conflict, UnprocessableEntity],
  serviceErrors: PrismaServiceErrors,
  protocol: PrismaProtocol,
  retry: Retry.Retry,
  telemetry: TELEMETRY,
  span: 'CreateServiceDeployment',
}));
