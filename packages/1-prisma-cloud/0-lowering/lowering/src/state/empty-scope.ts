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
 * whose state is missing: it carries a `logicalId`, which a deploy sets on
 * every row it creates, or it is the legacy state database, which marks an
 * environment an older Composer version deployed before `logicalId` existed.
 *
 * The rule is the same for apps, databases and buckets, whoever set the
 * `logicalId`. A deploy finds its own rows by `logicalId`, so it never reads,
 * changes or deletes a row without one.
 */
const belongsToADeploy = (resource: LiveResource): boolean =>
  resource.logicalId !== null ||
  (resource.kind === 'database' && resource.name === LEGACY_STATE_DATABASE_NAME);

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * The app that deployed `rows`, when their addresses name one: an address is the app's name, a dot
 * and the rest. An address without a dot was written by Composer 0.30 to 0.34, which left the app's
 * name out, so the first part of the others is not an app's name either.
 */
function appThatDeployed(rows: readonly LiveResource[]): string | undefined {
  const names = new Set(
    rows.map(({ logicalId }) => (logicalId?.includes('.') ? logicalId.split('.')[0] : undefined)),
  );
  const [name] = names;
  return names.size === 1 && name !== undefined && APP_NAME.test(name) ? name : undefined;
}

/**
 * A Project without a `logicalId` is found by its display name, so an app whose Project was renamed
 * is deployed under the new name and finds no state. Its resources are healthy: never advise
 * deleting anything here.
 */
function otherAppMessage(
  projectId: string,
  branchId: string,
  stack: string,
  rows: readonly LiveResource[],
): string {
  const app = appThatDeployed(rows);
  const names = rows.map((r) => `${r.kind} "${r.logicalId}"`).join(', ');
  return (
    `the Branch ${branchId} of the Project ${projectId} has no deploy state for the app "${stack}", but ` +
    `holds ${String(rows.length)} resource(s) deployed under another app name: ${names}. None of them was changed. ` +
    (app === undefined
      ? ''
      : `The app that deployed them is "${app}", unless they were deployed by a Composer version before 0.35.0, ` +
        'which left the app name out. ') +
    'If this app or its Project was renamed, give both the old name again, then deploy again. For the Project, run ' +
    `\`prisma project rename ${app ?? '<old name>'} --project ${projectId}\`. ` +
    'If this is a different app, deploy it under a name that no other Project has.'
  );
}

function olderStateMessage(branchId: string, stack: string, rows: readonly LiveResource[]): string {
  return (
    `the Branch ${branchId} (stack "${stack}") has no deploy state, but already ` +
    `holds ${String(rows.length)} resource(s): ${describe(rows)}. Without state, a deploy would try to ` +
    'recreate them and a destroy would remove nothing. This happens when the environment was deployed ' +
    'by a Composer version that kept deploy state elsewhere. Destroy the environment with that version, ' +
    'then deploy again. If you cannot, delete the environment (its branch, or the project for production) ' +
    'in the Prisma Console or via the Management API, then deploy again. Either way, the data in its ' +
    'databases and buckets is deleted. If the resources belong to something other than this app, deploy ' +
    'into a different project.'
  );
}

const describe = (rows: readonly LiveResource[]): string =>
  rows.map((r) => `${r.kind} "${r.name}"`).join(', ');

/**
 * The empty-scope-with-live-resources case: the platform state API holds no
 * resources for (stack, Alchemy stage) while the target Branch already has
 * resources that belong to a deploy ({@link belongsToADeploy}) — the
 * environment was deployed by an older Composer version whose state store is
 * never read, or under another app name. The rows could be
 * identified by logicalId, but the rest of the state could not be rebuilt from
 * them (ADR-0057), so fail once, up front.
 *
 * A fresh deploy passes: its Branch is empty, or holds only resources that
 * do not belong to a deploy. It prints their names, because Composer will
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
    const resources = live.filter(belongsToADeploy);
    if (resources.length === 0) {
      if (live.length > 0) {
        yield* Effect.sync(() => {
          console.log(`Not managed by this deploy: ${describe(live)}.`);
        });
      }
      return;
    }
    const underAnotherName = resources.filter(
      ({ logicalId }) => logicalId !== null && logicalId.split('.')[0] !== stack,
    );
    return yield* Effect.fail(
      new PrismaApiError({
        status: 0,
        message:
          underAnotherName.length > 0
            ? otherAppMessage(projectId, branchId, stack, underAnotherName)
            : olderStateMessage(branchId, stack, resources),
      }),
    );
  });
