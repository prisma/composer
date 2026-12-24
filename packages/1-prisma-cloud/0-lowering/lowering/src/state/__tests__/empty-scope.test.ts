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
    expect(message).toContain(`the Branch ${branchId} (stack "${stack}") has no deploy state`);
    expect(message).toContain(branchId);
    expect(message).toContain('app "storefront.web"');
    expect(message).toContain('app "storefront.worker"');
    expect(message).toContain('a deploy would try to recreate them');
  });

  test('a database-only legacy environment fails too — a legacy prisma-composer-state database alone trips the guard', async () => {
    const state = newFakeState({
      databases: [{ id: 'db-1', name: 'prisma-composer-state', projectId: PROJECT_ID, branchId }],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    const message = (error as PrismaApiError).message;
    expect(message).toContain('1 resource(s)');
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
    expect((error as PrismaApiError).message).toContain('bucket "files"');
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
    expect((error as PrismaApiError).message).toContain('database "catalog"');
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
    expect(message).toContain('database "database"');
    expect(message).toContain('bucket "files"');
  });

  const app = (logicalId: string) => ({
    id: logicalId,
    name: logicalId,
    projectId: PROJECT_ID,
    branchId,
    logicalId,
  });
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

  test.each([
    ['resources of this app', { apps: [app('storefront.web')] }],
    ['the legacy state database', { databases: [legacyDatabase] }],
  ])(
    '%s without state: destroy with the older version first, and the data goes',
    async (_, rows) => {
      const message = await refusal(rows);

      expect(message).toContain('a Composer version that kept deploy state elsewhere');
      expect(message.indexOf('Destroy the environment with that version')).toBeGreaterThan(0);
      expect(message.indexOf('delete the environment')).toBeGreaterThan(
        message.indexOf('Destroy the environment with that version'),
      );
      expect(message).toContain('the data in its databases and buckets is deleted');
      expect(message).not.toContain('project rename');
    },
  );

  test('resources of an app with another name: names it, the Project and the way back, and advises no deletion', async () => {
    const message = await refusal({ apps: [app('zeus-before.web')] });

    expect(message).toContain(`Project ${PROJECT_ID}`);
    expect(message).toContain('for the app "storefront"');
    expect(message).toContain('app "zeus-before.web". None of them was changed.');
    expect(message).toContain('The app that deployed them is "zeus-before"');
    expect(message).toContain(`\`prisma project rename zeus-before --project ${PROJECT_ID}\``);
    expect(message).toContain('under a name that no other Project has');
    expect(message).not.toMatch(/delete|remove|destroy/i);
  });

  test('a name that only starts with this app name is another app', async () => {
    expect(await refusal({ apps: [app('storefront-old.web')] })).toContain('is "storefront-old"');
  });

  test('both kinds present: the text that advises no deletion', async () => {
    const message = await refusal({
      apps: [app('storefront.web'), app('zeus-before.web')],
      databases: [legacyDatabase],
    });

    expect(message).toContain(
      '1 resource(s) deployed under another app name: app "zeus-before.web"',
    );
    expect(message).not.toMatch(/delete|remove|destroy/i);
  });

  test.each([
    ['addresses from before the app name was part of them', ['web', 'auth.api']],
    ['resources of two other apps', ['first.web', 'second.web']],
    ['a name that no app can have', ['$(id).web']],
  ])('%s: names no app, and leaves the old name open in the command', async (_, ids) => {
    const message = await refusal({ apps: ids.map(app) });

    expect(message).not.toContain('The app that deployed them');
    expect(message).toContain(`\`prisma project rename <old name> --project ${PROJECT_ID}\``);
    expect(message).not.toMatch(/delete|remove|destroy/i);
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
