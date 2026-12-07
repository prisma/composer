import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { type ManagementApiClient, ManagementClient } from '../client.ts';
import { call, PrismaApiError } from '../http.ts';
import { type LiveResource, listLiveResources } from '../live-resources.ts';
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

/** The name older Composer versions gave the state database they kept on each environment's Branch. */
const LEGACY_STATE_DATABASE_NAME = 'prisma-composer-state';

/**
 * Whether a resource on a Branch with no deploy state belongs to a deploy
 * whose state is missing: it carries a `logicalId`, which only a deploy
 * writes, or it is the legacy state database, which marks an environment an
 * older Composer version deployed before `logicalId` existed.
 *
 * The rule is the same for apps, databases and buckets. Any other resource was
 * created outside a Composer deploy, and a deploy finds its own rows by
 * `logicalId`, so it never reads, changes or deletes such a row.
 */
const belongsToADeploy = (resource: LiveResource): boolean =>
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
 * A fresh deploy passes: its Branch is empty, or holds only resources that
 * were created outside a deploy. It prints their names, because Composer will
 * not manage them. Connections are not counted:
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
    const live = yield* listLiveResources(client, projectId, branchId);
    const describe = (list: readonly LiveResource[]) =>
      list.map((r) => `${r.kind} "${r.name}"`).join(', ');
    const resources = live.filter(belongsToADeploy);
    if (resources.length === 0) {
      if (live.length > 0) {
        yield* Effect.sync(() => {
          console.log(`Not managed by this deploy: ${describe(live)}.`);
        });
      }
      return;
    }
    const names = describe(resources);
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
