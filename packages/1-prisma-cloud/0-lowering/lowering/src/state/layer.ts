import type { CallerCredentials } from '@internal/core/config';
import { blindCast } from '@internal/foundation/casts';
import * as Prisma from '@internal/prisma-provider';
import { Stack, type StackServices } from 'alchemy';
import {
  makeHttpStateStore,
  type PersistedState,
  type ReplacedResourceState,
  State,
  type StateService,
} from 'alchemy/State';
import * as Cache from 'effect/Cache';
import * as Effect from 'effect/Effect';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { buildsApi } from '../builds/api.ts';
import { BUILD_ID_ENV } from '../builds/resources.ts';
import { withResourceReporting } from '../builds/state-store.ts';
import * as client from '../client.ts';
import { resolveDefaultBranchId } from '../container.ts';
import { suppliedClientOrigin, tokenClientOrigin } from '../credentials.ts';
import { managementApiHttpClientLayer } from '../management-api-http-client.ts';
import { failOnEmptyScopeWithLiveResources, scopeOccupied } from './empty-scope.ts';
import { hostedStateBootstrapError } from './errors.ts';
import {
  acquireDeployLease,
  heartbeatDeployLease,
  LEASE_HEADER,
  redactLeaseHeader,
  releaseDeployLease,
} from './lease.ts';
import {
  isDeploymentRow,
  migrateLegacyResourceState,
  variableDependents,
  withoutDependents,
} from './legacy-resources.ts';
import { liveDatabaseRow, type UnfinishedReplacement } from './live-database-row.ts';

/**
 * The hosted Alchemy state store: alchemy's stock HTTP state client pointed
 * at the platform state API
 * (`/v1/projects/{projectId}/branches/{branchId}/alchemy-state`). On layer
 * init (scoped, once per stack run): resolve the environment's Branch, acquire the
 * (stack, Alchemy stage) deploy lease, fork its heartbeat, run the migration guard,
 * and build the stock store. Finalizers (reverse order): interrupt the
 * heartbeat, release the lease. The Management API plumbing
 * (`ManagementClient`, supplied or built from `PRISMA_SERVICE_TOKEN`) and the store's `HttpClient` are
 * provided internally, so the returned layer's only requirements are the
 * ones alchemy itself already provides to every state store
 * (`StackServices`).
 *
 * Any bootstrap failure is wrapped into an operator-facing
 * `HostedStateBootstrapError` (naming the Project/Branch and the step that
 * failed — see `errors.ts`) before dying the layer (loud, immediate,
 * unrecoverable) rather than surfacing as a typed error — matching core's
 * `LowerOptions.state: Layer.Layer<State, never, StackServices>` contract
 * and alchemy's own convention (e.g. a missing state store is `Effect.die`
 * in `Stack.make`).
 */
export const prismaStateLayer = (
  ids: {
    readonly projectId: string;
    readonly branchId?: string;
    /** The project's default Branch id, when the deploy targets `production` — skips re-resolving it. */
    readonly defaultBranchId?: string;
  },
  credentials?: Pick<CallerCredentials<client.ManagementApiClient>, 'client'>,
): Layer.Layer<State, never, StackServices> => {
  const suppliedOrigin =
    credentials?.client === undefined ? undefined : suppliedClientOrigin(process.env);
  return Layer.unwrap(
    (suppliedOrigin === undefined ? tokenClientOrigin() : Effect.succeed(suppliedOrigin)).pipe(
      Effect.map((origin) => stateLayerAgainst(origin, ids, credentials)),
    ),
  ).pipe(Layer.orDie);
};

/**
 * The stock service with legacy Composer resource rows rewritten to the
 * current shapes as they are read (see legacy-resources.ts) —
 * reads only; rows written by this version already have them.
 *
 * A stored variable's row also loses its dependency on deployments: a deployment
 * has its own copy of the variable, so deleting the variable need not wait for an
 * old deployment to stop.
 *
 * An unfinished replacement of a database becomes one live row, so no database is
 * deleted as the old one (see live-database-row.ts).
 */
export const migrateRowsOnRead = (service: StateService) =>
  Effect.gen(function* () {
    const deployments = yield* Cache.make({
      capacity: Number.POSITIVE_INFINITY,
      lookup: (key: string) =>
        Effect.map(service.get(JSON.parse(key)), (row) =>
          isDeploymentRow(migrateLegacyResourceState(row)),
        ),
    });
    const unfinished = new Map<string, UnfinishedReplacement>();

    const migrateRow = (
      scope: { readonly stack: string; readonly stage: string },
      value: unknown,
    ) =>
      Effect.gen(function* () {
        const { row, replacement } = liveDatabaseRow(migrateLegacyResourceState(value));
        if (replacement !== undefined) unfinished.set(replacement.instanceId, replacement);
        const dependents = yield* Effect.filter(
          variableDependents(row),
          (fqn) =>
            Cache.get(deployments, JSON.stringify({ stack: scope.stack, stage: scope.stage, fqn })),
          { concurrency: 'unbounded' },
        );
        return withoutDependents(row, new Set(dependents));
      });

    /** Says what became of an unfinished replacement, once the engine has written the row that ends it. */
    const reportEnd = (written: PersistedState) =>
      Effect.gen(function* () {
        if (written.kind === 'action') return;
        const { fqn: address, instanceId } = written;
        const replacement = unfinished.get(instanceId);
        if (replacement === undefined) return;
        const { database, olderDatabases } = replacement;
        if (written.status === 'deleting') {
          unfinished.delete(instanceId);
          for (const id of olderDatabases) {
            yield* Effect.logWarning(Prisma.olderDatabaseLeftBehind(address, id));
          }
        }
        if (written.status === 'updated') {
          unfinished.delete(instanceId);
          const now: string = written.attr['databaseId'];
          if (olderDatabases.length === 0 && now === database) {
            yield* Effect.logInfo(Prisma.replacementDropped('database', address, now));
          }
          for (const id of olderDatabases) {
            yield* Effect.logWarning(Prisma.olderDatabaseKept(address, id, now));
          }
        }
      });

    const migrated: StateService = {
      ...service,
      set: (request) => Effect.tap(service.set(request), () => reportEnd(request.value)),
      get: (request) =>
        Effect.flatMap(service.get(request), (value) =>
          value === undefined
            ? Effect.undefined
            : Effect.map(migrateRow(request, value), (row) =>
                blindCast<
                  PersistedState,
                  'the migration only rewrites legacy Composer resource rows to the current field names and shortens a downstream list; every other value passes through unchanged, so the PersistedState shape is preserved'
                >(row),
              ),
        ),
      getReplacedResources: (request) =>
        Effect.flatMap(service.getReplacedResources(request), (rows) =>
          Effect.all(
            rows.map((value) =>
              Effect.map(migrateRow(request, value), (row) =>
                blindCast<
                  ReplacedResourceState,
                  'the migration only rewrites legacy Composer resource rows to the current field names and shortens a downstream list; the replaced status and envelope shape are preserved'
                >(row),
              ),
            ),
          ).pipe(Effect.map((rows) => rows.filter(({ status }) => status === 'replaced'))),
        ),
    };
    return migrated;
  });

/** `prismaStateLayer` with the API origin injectable — split out so tests can point it at a fake state API. */
export const stateLayerAgainst = (
  apiOrigin: string,
  ids: {
    readonly projectId: string;
    readonly branchId?: string;
    readonly defaultBranchId?: string;
  },
  credentials?: Pick<CallerCredentials<client.ManagementApiClient>, 'client'>,
): Layer.Layer<State, never, StackServices> => {
  const { projectId, branchId, defaultBranchId } = ids;
  const dependencies = client.suppliedOrFromEnv(credentials, apiOrigin);

  return Layer.effect(
    State,
    Effect.gen(function* () {
      const stack = yield* Stack;
      const container = branchId === undefined ? projectId : `${projectId}/${branchId}`;
      const bootstrapError = (step: string) => (cause: unknown) =>
        hostedStateBootstrapError(container, step, cause);

      const mgmt = yield* client.ManagementClient;

      // A non-production environment carries its branchId; production carries defaultBranchId —
      // re-resolved via the Management API only when neither is present.
      const stateBranchId =
        branchId ??
        defaultBranchId ??
        (yield* resolveDefaultBranchId(mgmt, projectId).pipe(
          Effect.mapError(bootstrapError('resolving the default branch')),
        ));

      const scope = { projectId, branchId: stateBranchId, stack: stack.name, stage: stack.stage };

      const lease = yield* acquireDeployLease(mgmt, scope).pipe(
        Effect.mapError(bootstrapError('acquiring the deploy lease')),
      );
      yield* Effect.addFinalizer(() => releaseDeployLease(mgmt, scope, lease));
      yield* Effect.forkScoped(heartbeatDeployLease(mgmt, scope, lease));

      // Before the store exists — so the check precedes Alchemy's first state
      // read. An empty scope with live resources (apps, databases, buckets)
      // on the Branch means the environment's state is elsewhere (an older Composer
      // version) or the resources are foreign: refuse before Alchemy mutates any.
      const occupied = yield* scopeOccupied(mgmt, scope, lease).pipe(
        Effect.mapError(bootstrapError('probing the deploy state scope')),
      );
      if (!occupied) {
        yield* failOnEmptyScopeWithLiveResources(projectId, stateBranchId, stack.name).pipe(
          Effect.provideService(client.ManagementClient, mgmt),
          Effect.mapError(bootstrapError('checking the empty deploy state scope')),
        );
      }

      // `mgmt` authenticates the store's requests, and the HttpClient drops
      // the empty bearer header the store sets from `authToken`.
      const service = yield* makeHttpStateStore({
        url: `${apiOrigin}/v1/projects/${projectId}/branches/${stateBranchId}/alchemy-state`,
        authToken: '',
        transformClient: HttpClientRequest.setHeader(LEASE_HEADER, Redacted.value(lease.leaseId)),
        id: 'prisma-postgres',
      }).pipe(Effect.provide(managementApiHttpClientLayer(mgmt, apiOrigin)));

      const migrated = yield* migrateRowsOnRead(service);

      // Report what this run touches to the build it belongs to, when there
      // is one. There is none when nothing created a build — a destroy, or a
      // deploy whose extension started no report — and reporting resources
      // against no build is impossible, so
      // the store is used unwrapped and the deploy is unaffected.
      const buildId = process.env[BUILD_ID_ENV];
      if (buildId === undefined || buildId.length === 0) {
        return Effect.succeed(migrated);
      }

      const { store, reporter } = withResourceReporting(
        migrated,
        buildsApi({
          // The same client the lease and the scope probe already use.
          client: mgmt,
          warn: (message) => {
            console.warn(message);
          },
        }),
        buildId,
      );
      // Before the lease is released, so the run still holds the Branch's lease
      // while its last reports land. Never fails: a report that did not
      // arrive must not become a deploy that did not finish.
      yield* Effect.addFinalizer(() => Effect.promise(() => reporter.drain()));

      return Effect.succeed(store);
    }).pipe(Effect.provide(dependencies)),
  ).pipe(Layer.orDie, Layer.merge(redactLeaseHeader));
};
