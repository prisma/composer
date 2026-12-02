import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { type ManagementApiClient, ManagementClient } from '../client.ts';
import { call, PrismaApiError } from '../http.ts';
import { collectPages } from '../pagination.ts';
import type { DeployLease, LeaseScope } from './lease.ts';

/**
 * Whether the platform state API holds any resources for (stack, Alchemy stage).
 * Requires the live deploy lease — the listing runs under it, like every
 * state operation.
 */
export const scopeOccupied = (
  client: ManagementApiClient,
  scope: LeaseScope,
  lease: DeployLease,
): Effect.Effect<boolean, PrismaApiError> =>
  call(() =>
    client.GET(
      '/v1/projects/{projectId}/branches/{branchId}/alchemy-state/state/stacks/{stack}/stages/{stage}/resources',
      {
        params: {
          path: {
            projectId: scope.projectId,
            branchId: scope.branchId,
            stack: scope.stack,
            stage: scope.stage,
          },
          header: { 'alchemy-state-lease-id': Redacted.value(lease.leaseId) },
        },
      },
    ),
  ).pipe(Effect.map((fqns) => fqns.length > 0));

interface ListedResource {
  readonly id: string;
  readonly name: string;
  readonly logicalId: string | null;
}

interface BranchResource {
  readonly kind: 'app' | 'database' | 'bucket';
  readonly name: string;
  readonly logicalId: string | null;
}

/** The name older Composer versions gave the state database they kept on each environment's Branch. */
const LEGACY_STATE_DATABASE_NAME = 'prisma-composer-state';

// Bounded (collectPages): these checks run under the deploy lease, so broken
// pagination must fail loudly, never hang or pass on a partial listing.
// Connections are deliberately not listed — they are children of databases,
// so the database listing already covers every Branch that has one.
const listBranchResources = (
  client: ManagementApiClient,
  projectId: string,
  branchId: string,
): Effect.Effect<readonly BranchResource[], PrismaApiError> =>
  Effect.gen(function* () {
    const query = (cursor: string | undefined) =>
      cursor === undefined ? { projectId, branchId } : { projectId, branchId, cursor };
    const apps: readonly ListedResource[] = yield* collectPages(
      `apps on branch ${branchId}`,
      (cursor) => call(() => client.GET('/v1/apps', { params: { query: query(cursor) } })),
    );
    const databases: readonly ListedResource[] = yield* collectPages(
      `databases on branch ${branchId}`,
      (cursor) => call(() => client.GET('/v1/databases', { params: { query: query(cursor) } })),
    );
    const buckets: readonly ListedResource[] = yield* collectPages(
      `buckets on branch ${branchId}`,
      (cursor) => call(() => client.GET('/v1/buckets', { params: { query: query(cursor) } })),
    );
    const as = (kind: BranchResource['kind']) => (r: ListedResource) => ({
      kind,
      name: r.name,
      logicalId: r.logicalId ?? null,
    });
    return [...apps.map(as('app')), ...databases.map(as('database')), ...buckets.map(as('bucket'))];
  });

/**
 * Whether a resource on a Branch with no deploy state belongs to a deploy
 * whose state is missing.
 *
 * - An app does. Composer deploys apps, and so do the tools that deploy
 *   without it, so an app on the Branch is never unrelated to this one.
 * - A database or bucket does when it carries a `logicalId`: only a deploy
 *   writes one.
 * - The legacy state database does: it marks an environment that an older
 *   Composer version deployed, whose resources predate `logicalId`.
 *
 * Any other database or bucket was created outside a deploy, in the Console
 * for example. A deploy finds its own rows by `logicalId`, so it never reads,
 * changes or deletes such a row.
 */
const belongsToADeploy = (resource: BranchResource): boolean =>
  resource.kind === 'app' ||
  resource.logicalId !== null ||
  (resource.kind === 'database' && resource.name === LEGACY_STATE_DATABASE_NAME);

/**
 * The empty-scope-with-live-resources case: the platform state API holds no
 * resources for (stack, Alchemy stage) while the target Branch already has
 * resources that belong to a deploy ({@link belongsToADeploy}) — the
 * environment was deployed by an older Composer version whose state store is
 * never read, or by something other than this app. The rows could be
 * identified by logicalId, but the rest of the state could not be rebuilt from
 * them (ADR-0057), so fail once, up front.
 *
 * A fresh deploy passes: its Branch is empty, or holds only databases and
 * buckets that were created outside a deploy. Connections are not counted:
 * they are children of databases, which are. Local dev never reaches this: it
 * lowers with `state: devState()`, Alchemy's local file store (execute-dev.ts).
 */
export const failOnEmptyScopeWithLiveResources = (
  projectId: string,
  branchId: string,
  stack: string,
): Effect.Effect<void, PrismaApiError, ManagementClient> =>
  Effect.gen(function* () {
    const client = yield* ManagementClient;
    const resources = (yield* listBranchResources(client, projectId, branchId)).filter(
      belongsToADeploy,
    );
    if (resources.length === 0) return;
    const names = resources.map((r) => `${r.kind} "${r.name}"`).join(', ');
    return yield* Effect.fail(
      new PrismaApiError({
        status: 0,
        message:
          `the Branch ${branchId} (stack "${stack}") has no deploy state, but already ` +
          `holds ${String(resources.length)} resource(s): ${names}. Without state, a deploy would try to ` +
          'recreate them and a destroy would remove nothing. This happens when the environment was deployed ' +
          'by a Composer version that kept deploy state elsewhere, or when the resources belong to ' +
          'something other than this app. Delete the environment (its branch, or the project for production) ' +
          'in the Prisma Console or via the Management API, then deploy again; an environment from an older ' +
          'version can instead be destroyed with that version first. If the resources belong to ' +
          'something else, remove them or deploy into a different project.',
      }),
    );
  });
