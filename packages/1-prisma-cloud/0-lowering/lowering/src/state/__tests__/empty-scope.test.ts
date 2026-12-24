import { describe, expect, spyOn, test } from 'bun:test';
import * as Effect from 'effect/Effect';
import { ManagementClient } from '../../client.ts';
import { PrismaApiError } from '../../http.ts';
import { failOnEmptyScopeWithLiveResources } from '../empty-scope.ts';
import { fakeClient, newFakeState, PROJECT_ID } from './fake-management-api.ts';

describe('failOnEmptyScopeWithLiveResources', () => {
  const branchId = 'br-default';
  const stack = 'storefront';

  const check = (state = newFakeState()) =>
    Effect.runPromise(
      failOnEmptyScopeWithLiveResources(PROJECT_ID, branchId, stack).pipe(
        Effect.provideService(ManagementClient, fakeClient(state)),
      ),
    );

  test('an empty target branch passes — a genuinely fresh deploy proceeds', async () => {
    await expect(check()).resolves.toBeUndefined();
  });

  test('live apps on the target branch fail with ONE error naming the empty scope, the branch, and every app', async () => {
    const state = newFakeState({
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.web',
        },
        {
          id: 'app-2',
          name: 'storefront.worker',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.worker',
        },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    const message = (error as PrismaApiError).message;
    expect(message).toContain(`the Branch ${branchId} has no deploy state for the app "${stack}"`);
    expect(message).toContain(branchId);
    expect(message).toContain('app "storefront.web"');
    expect(message).toContain('app "storefront.worker"');
  });

  test('a database-only legacy environment fails too — a legacy prisma-composer-state database alone trips the guard', async () => {
    const state = newFakeState({
      databases: [{ id: 'db-1', name: 'prisma-composer-state', projectId: PROJECT_ID, branchId }],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    const message = (error as PrismaApiError).message;
    expect(message).toContain('database "prisma-composer-state"');
    expect(message).toContain('has no deploy state');
  });

  test('a bucket that a deploy created fails too — it carries a logicalId', async () => {
    const state = newFakeState({
      buckets: [
        {
          id: 'bkt-1',
          name: 'files',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.files',
        },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    expect((error as PrismaApiError).message).toContain('bucket "storefront.files"');
  });

  test('a database that a deploy created fails too — it carries a logicalId', async () => {
    const state = newFakeState({
      databases: [
        {
          id: 'db-1',
          name: 'catalog',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.catalog',
        },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    expect((error as PrismaApiError).message).toContain('database "storefront.catalog"');
  });

  test('a database and a bucket created outside a deploy pass — a first deploy goes into a project that already has them', async () => {
    const state = newFakeState({
      databases: [{ id: 'db-1', name: 'Development', projectId: PROJECT_ID, branchId }],
      buckets: [{ id: 'bkt-1', name: 'uploads', projectId: PROJECT_ID, branchId }],
    });

    await expect(check(state)).resolves.toBeUndefined();
  });

  test('an app with a logicalId fails, and a database without one is not named', async () => {
    const state = newFakeState({
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.web',
        },
      ],
      databases: [{ id: 'db-1', name: 'Development', projectId: PROJECT_ID, branchId }],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    const message = (error as PrismaApiError).message;
    expect(message).toContain('1 resource(s)');
    expect(message).toContain('app "storefront.web"');
    expect(message).not.toContain('Development');
  });

  test('an app without a logicalId passes like a database or bucket without one, and is named as not managed', async () => {
    const state = newFakeState({
      apps: [{ id: 'app-1', name: 'api', projectId: PROJECT_ID, branchId }],
      databases: [{ id: 'db-1', name: 'Development', projectId: PROJECT_ID, branchId }],
    });
    const log = spyOn(console, 'log').mockImplementation(() => {});

    try {
      await expect(check(state)).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith(
        'Not managed by this deploy: app "api", database "Development".',
      );
    } finally {
      log.mockRestore();
    }
  });

  test('mixed kinds are all named, each with its kind', async () => {
    const state = newFakeState({
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.web',
        },
      ],
      databases: [
        {
          id: 'db-1',
          name: 'database',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.db',
        },
      ],
      buckets: [
        {
          id: 'bkt-1',
          name: 'files',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.files',
        },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    const message = (error as PrismaApiError).message;
    expect(message).toContain('3 resource(s)');
    expect(message).toContain('app "storefront.web"');
    expect(message).toContain('database "storefront.db"');
    expect(message).toContain('bucket "storefront.files"');
  });

  const app = (logicalId: string) => ({
    id: logicalId,
    name: logicalId,
    projectId: PROJECT_ID,
    branchId,
    logicalId,
  });
  const own = { id: PROJECT_ID, name: 'storefront', workspace: { id: 'wksp_w1' } };
  const unrelated = { id: 'proj-2', name: 'blog', workspace: { id: 'wksp_w1' } };
  const legacyDatabase = {
    id: 'db-1',
    name: 'prisma-composer-state',
    projectId: PROJECT_ID,
    branchId,
  };
  const refusal = async (rows: Parameters<typeof newFakeState>[0]): Promise<string> => {
    const error: unknown = await check(newFakeState(rows)).catch((e: unknown) => e);
    if (!(error instanceof PrismaApiError)) throw new Error('expected a refusal');
    return error.message;
  };

  const ADVISES_DELETING = /\bdelete the environment|Destroy the environment/;

  test('only the legacy state database: destroy with the older version first, and the data goes', async () => {
    const message = await refusal({ databases: [legacyDatabase] });

    const destroy = message.indexOf('Destroy the environment with the version that deployed it');
    expect(destroy).toBeGreaterThan(0);
    expect(message.indexOf('delete the environment')).toBeGreaterThan(destroy);
    expect(message).toContain('the data in its databases and buckets is deleted');
    expect(message).toContain('deletes every environment in it');
    expect(message).not.toContain('project rename');
  });

  test.each([
    ['alone', []],
    ['beside the legacy state database', [legacyDatabase]],
  ])(
    "this app's own resources, %s: the state is missing, and no older version is blamed",
    async (_, databases) => {
      const message = await refusal({ apps: [app('storefront.web')], databases });

      expect(message).toContain(
        '1 resource(s) with its name: app "storefront.web". Nothing was changed',
      );
      expect(message).toContain('cannot tell why the state is missing');
      expect(message).toContain('only if no other Project has that name');
      expect(message).toContain('rename the Project first, then deploy again');
      expect(message).toContain('Do not delete resources you need');
      expect(message).not.toMatch(ADVISES_DELETING);
      expect(message).not.toContain('older Composer');
    },
  );

  test('resources of an app with another name: the way back, Project first, and nothing about deleting', async () => {
    const message = await refusal({ apps: [app('zeus-before.web')], projects: [own, unrelated] });

    expect(message).toBe(
      `the Branch ${branchId} has no deploy state for the app "storefront", but holds 1 resource(s) deployed ` +
        'under another app name: app "zeus-before.web". Nothing was changed. If the app or its Project was ' +
        `renamed, go back to the old name, probably "zeus-before": first run \`prisma project rename <old name> --project ${PROJECT_ID}\`, ` +
        'then deploy again, under that name if your code or command states one. Deploying under it before ' +
        'the Project has it would create a second Project. If this is a different app, deploy it under a name that no other Project has.',
    );
  });

  test.each([
    ['as its logicalId', { name: 'Daisy', logicalId: 'zeus-before' }],
    ['as its display name', { name: 'zeus-before' }],
    ['in the other spelling of the workspace id', { name: 'zeus-before', workspace: { id: 'w1' } }],
  ])('another Project has the old name %s: no way back is offered', async (_, other) => {
    const message = await refusal({
      apps: [app('zeus-before.web')],
      projects: [own, unrelated, { id: 'proj-other', workspace: own.workspace, ...other }],
    });

    expect(message).toContain(`could now go to another Project: "${other.name}" (proj-other)`);
    expect(message).toContain(
      'Do not rename this Project back, and do not deploy under the old name',
    );
    expect(message).toContain('Ask the owner of the app');
    expect(message).not.toContain('project rename');
  });

  test('a Project with the old name in another workspace is no obstacle', async () => {
    const message = await refusal({
      apps: [app('zeus-before.web')],
      projects: [
        own,
        unrelated,
        { id: 'proj-other', name: 'zeus-before', workspace: { id: 'wksp_w2' } },
      ],
    });

    expect(message).toContain('probably "zeus-before": first run');
  });

  test.each([
    ['the lookup fails', undefined],
    ['the token sees only this Project', [own]],
    ['this Project is not in the listing', [unrelated]],
  ])('%s: the refusal still comes, and the way back has a condition', async (_, projects) => {
    const message = await refusal({
      apps: [app('zeus-before.web')],
      ...(projects === undefined ? {} : { projects }),
    });

    expect(message).toMatch(
      /probably "zeus-before", but only if no other Project has that name .*: first run `prisma project rename/,
    );
  });

  test('a name that only starts with this app name is another app', async () => {
    expect(await refusal({ apps: [app('storefront-old.web')] })).toContain(
      'probably "storefront-old"',
    );
  });

  test('all kinds present: the text for another app', async () => {
    const message = await refusal({
      apps: [app('storefront.web'), app('zeus-before.web')],
      databases: [legacyDatabase],
    });

    expect(message).toContain(
      '1 resource(s) deployed under another app name: app "zeus-before.web"',
    );
    expect(message).not.toMatch(/delete|destroy/i);
  });

  test.each([
    ['addresses from before the app name was part of them', ['web', 'auth.api']],
    ['resources of two other apps', ['first.web', 'second.web']],
    ['a name that no app can have', ['$(id).web']],
  ])('%s: guesses no old name', async (_, ids) => {
    const message = await refusal({ apps: ids.map(app), projects: [own, unrelated] });

    expect(message).toContain(
      'go back to the old name, but only if no other Project has that name',
    );
    expect(message).not.toContain('probably');
  });

  test('a multi-page listing is walked to the end — apps beyond the first page still fail the check by name', async () => {
    const state = newFakeState({
      appsPageSize: 1,
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.web',
        },
        {
          id: 'app-2',
          name: 'storefront.worker',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.worker',
        },
        {
          id: 'app-3',
          name: 'storefront.jobs',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.jobs',
        },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    const message = (error as PrismaApiError).message;
    expect(message).toContain('3 resource(s)');
    expect(message).toContain('app "storefront.web"');
    expect(message).toContain('app "storefront.worker"');
    expect(message).toContain('app "storefront.jobs"');
    // Each app appears exactly once — pagination never double-counts.
    expect(message.match(/storefront\.web/g)).toHaveLength(1);
  });

  test('a non-advancing cursor fails as broken pagination — never a verdict from a partial listing', async () => {
    const state = newFakeState({
      appsPageSize: 1,
      appsCursorStuck: true,
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.web',
        },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    const message = (error as PrismaApiError).message;
    expect(message).toContain('pagination appears broken');
    expect(message).not.toContain('storefront.web');
  });

  test('a stuck EMPTY page (data: [], hasMore: true) also fails — it must not read as "no apps, proceed"', async () => {
    const state = newFakeState({ appsPageSize: 1, appsCursorStuck: true, apps: [] });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    expect((error as PrismaApiError).message).toContain('pagination appears broken');
  });

  test("resources on a DIFFERENT branch don't count — another environment's resources never block this one", async () => {
    const state = newFakeState({
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: PROJECT_ID,
          branchId: 'br-other',
          logicalId: 'storefront.web',
        },
      ],
      databases: [{ id: 'db-1', name: 'database', projectId: PROJECT_ID, branchId: 'br-other' }],
      buckets: [{ id: 'bkt-1', name: 'files', projectId: PROJECT_ID, branchId: 'br-other' }],
    });

    await expect(check(state)).resolves.toBeUndefined();
  });

  test("another project's resources don't count", async () => {
    const state = newFakeState({
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: 'proj-other',
          branchId,
          logicalId: 'storefront.web',
        },
      ],
      databases: [{ id: 'db-1', name: 'database', projectId: 'proj-other', branchId }],
    });

    await expect(check(state)).resolves.toBeUndefined();
  });
});
