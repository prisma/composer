import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { type ManagementApiClient, ManagementClient } from '../client.ts';
import { otherProjectsNamed } from '../container.ts';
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

type RowOfAnApp = LiveResource & { readonly logicalId: string };

const isRowOfAnApp = (resource: LiveResource): resource is RowOfAnApp =>
  resource.logicalId !== null;

/** The first part of an address: the name of the app that deployed the row, except in rows from Composer 0.30 to 0.34, whose addresses left it out. */
const firstPart = (row: RowOfAnApp): string => row.logicalId.split('.')[0] ?? row.logicalId;

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** The one app name `rows` point to. A current address always has a dot, so one without it means that no first part here is an app's name. */
function probableAppName(rows: readonly RowOfAnApp[]): string | undefined {
  const [name, ...others] = new Set(rows.map(firstPart));
  const usable = rows.every((row) => row.logicalId.includes('.')) && others.length === 0;
  return usable && name !== undefined && APP_NAME.test(name) ? name : undefined;
}

const byAddress = (rows: readonly RowOfAnApp[]): string =>
  rows.map((row) => `${row.kind} "${row.logicalId}"`).join(', ');

/** A Project without a `logicalId` is found by its display name, so renaming it leads here with healthy resources: never advise deleting them. */
const otherAppMessage = (
  client: ManagementApiClient,
  projectId: string,
  rows: readonly RowOfAnApp[],
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const name = probableAppName(rows);
    const holds = `holds ${String(rows.length)} resource(s) deployed under another app name: ${byAddress(rows)}. `;
    const namesakes =
      name === undefined
        ? undefined
        : yield* otherProjectsNamed(client, projectId, name).pipe(
            Effect.catch(() => Effect.undefined),
          );

    if (name !== undefined && namesakes !== undefined && namesakes.length > 0) {
      const others = namesakes.map((p) => `"${p.name}" (${p.id})`).join(', ');
      return (
        holds +
        'Nothing was changed, and what was deployed is still live. ' +
        `The old name is probably "${name}", but a deploy under it could now go to another Project: ${others}. ` +
        'Do not rename this Project back, and do not deploy under the old name: that could replace the other app and delete its data. ' +
        'Ask the owner of the app before you do anything.'
      );
    }

    const condition =
      namesakes === undefined
        ? ', but only if no other Project has that name (`prisma project list` shows them), because a deploy could replace the app in it'
        : '';
    return (
      `${holds}Nothing was changed. If the app or its Project was renamed, go back to the old name` +
      (name === undefined ? '' : `, probably "${name}"`) +
      `${condition}: first run \`prisma project rename <old name> --project ${projectId}\`, then deploy again, under that name if your code or command states one. ` +
      'Deploying under it before the Project has it would create a second Project. ' +
      'If this is a different app, deploy it under a name that no other Project has.'
    );
  });

/** No old state store explains these: no Composer version that used one wrote a `logicalId`. */
function ownRowsMessage(rows: readonly RowOfAnApp[]): string {
  return (
    `holds ${String(rows.length)} resource(s) with its name: ${byAddress(rows)}. ` +
    'Nothing was changed, and Composer cannot tell why the state is missing. ' +
    'Do not delete resources you need: their data goes with them. ' +
    'If the app or its Project was renamed, go back to the old name, but only if no other Project has that name (`prisma project list` shows them), because a deploy could replace the app in it: ' +
    'rename the Project first, then deploy again, under that name if your code or command states one. ' +
    'One known cause is that production was destroyed after an interrupted deploy, which can leave a resource behind. ' +
    'Only if that is what happened, delete what is left and deploy again.'
  );
}

const LEGACY_STATE_MESSAGE =
  `holds the database "${LEGACY_STATE_DATABASE_NAME}", in which older Composer versions kept that state. ` +
  'Destroy the environment with the version that deployed it, then deploy again. ' +
  'If you cannot, delete the environment (its branch, or the project for production) in the Prisma Console, ' +
  'then deploy again. Either way, the data in its databases and buckets is deleted. ' +
  'Deleting the project deletes every environment in it, not only production, with all their data and all variables.';

/**
 * The empty-scope-with-live-resources case: the platform state API holds no
 * resources for (stack, Alchemy stage) while the target Branch already has
 * resources that belong to a deploy ({@link belongsToADeploy}). The rest of
 * the state could not be rebuilt from their logicalIds (ADR-0057), so fail
 * once, up front, with the advice for the first case that applies:
 *
 * 1. Resources under another app name: go back to that name, unless another
 *    Project has it, because the deploy would then replace that Project's app.
 * 2. Resources under this app's name: the state is missing for an unknown reason.
 * 3. Only the legacy state database: an older Composer version deployed the
 *    environment, and its state store is never read.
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
          const names = live.map((r) => `${r.kind} "${r.name}"`).join(', ');
          console.log(`Not managed by this deploy: ${names}.`);
        });
      }
      return;
    }
    const rows = resources.filter(isRowOfAnApp);
    const underAnotherName = rows.filter((row) => firstPart(row) !== stack);
    const found =
      underAnotherName.length > 0
        ? yield* otherAppMessage(client, projectId, underAnotherName)
        : rows.length > 0
          ? ownRowsMessage(rows)
          : LEGACY_STATE_MESSAGE;
    return yield* Effect.fail(
      new PrismaApiError({
        status: 0,
        message: `the Branch ${branchId} has no deploy state for the app "${stack}", but ${found}`,
      }),
    );
  });
