import { describe, expect, spyOn, test } from 'bun:test';
import * as Effect from 'effect/Effect';
import { ManagementClient } from '../../client.ts';
import { PrismaApiError } from '../../http.ts';
import { failOnEmptyScopeWithLiveResources } from '../empty-scope.ts';
import { fakeClient, newFakeState, PROJECT_ID } from './fake-management-api.ts';

describe('failOnEmptyScopeWithLiveResources', () => {
  const branchId = 'br-default';
  const stack = 'demo-stack';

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
          latestDeploymentId: 'dep-web',
        },
        {
          id: 'app-2',
          name: 'storefront.worker',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.worker',
          latestDeploymentId: 'dep-worker',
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
        { id: 'bkt-1', name: 'files', projectId: PROJECT_ID, branchId, logicalId: 'shop.files' },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PrismaApiError);
    expect((error as PrismaApiError).message).toContain('bucket "files"');
  });

  test('a database that a deploy created fails too — it carries a logicalId', async () => {
    const state = newFakeState({
      databases: [
        { id: 'db-1', name: 'catalog', projectId: PROJECT_ID, branchId, logicalId: 'shop.catalog' },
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
          latestDeploymentId: 'dep-web',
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

  describe('an app with a logicalId and no deployment', () => {
    const notDeployed = {
      id: 'app-1',
      name: 'todo.web',
      projectId: PROJECT_ID,
      branchId,
      logicalId: 'todo.web',
      latestDeploymentId: null,
    };

    test('passes, and is named as not deployed yet', async () => {
      const state = newFakeState({
        apps: [notDeployed],
        databases: [{ id: 'db-1', name: 'Development', projectId: PROJECT_ID, branchId }],
      });
      const log = spyOn(console, 'log').mockImplementation(() => {});

      try {
        await expect(check(state)).resolves.toBeUndefined();
        expect(log.mock.calls).toEqual([
          ['Not managed by this deploy: database "Development".'],
          [
            'Not deployed yet: app "todo.web". This deploy uses each one whose logicalId is the address of a service in this app.',
          ],
        ]);
      } finally {
        log.mockRestore();
      }
    });

    test('fails once it has a live deployment', async () => {
      const state = newFakeState({ apps: [{ ...notDeployed, latestDeploymentId: 'dep-1' }] });

      const error: unknown = await check(state).catch((e: unknown) => e);

      expect((error as PrismaApiError).message).toContain('1 resource(s): app "todo.web".');
    });

    test('fails when its only deployment never went live, or was stopped', async () => {
      const state = newFakeState({ apps: [{ ...notDeployed, deployments: 1 }] });

      const error: unknown = await check(state).catch((e: unknown) => e);

      expect((error as PrismaApiError).message).toContain('1 resource(s): app "todo.web".');
    });

    test('does not let a database or a bucket with a logicalId pass, and the error names only those', async () => {
      const state = newFakeState({
        apps: [notDeployed],
        databases: [
          { id: 'db-1', name: 'catalog', projectId: PROJECT_ID, branchId, logicalId: 'todo.db' },
        ],
        buckets: [
          { id: 'bkt-1', name: 'files', projectId: PROJECT_ID, branchId, logicalId: 'todo.files' },
        ],
      });

      const error: unknown = await check(state).catch((e: unknown) => e);

      expect((error as PrismaApiError).message).toContain(
        '2 resource(s): database "catalog", bucket "files".',
      );
    });

    test('does not let a deployed app pass, and the error names only that app', async () => {
      const state = newFakeState({
        apps: [
          notDeployed,
          {
            id: 'app-2',
            name: 'todo.api',
            projectId: PROJECT_ID,
            branchId,
            logicalId: 'todo.api',
            latestDeploymentId: 'dep-1',
          },
        ],
      });

      const error: unknown = await check(state).catch((e: unknown) => e);

      expect((error as PrismaApiError).message).toContain('1 resource(s): app "todo.api".');
    });

    test('does not let the legacy state database pass', async () => {
      const state = newFakeState({
        apps: [notDeployed],
        databases: [{ id: 'db-1', name: 'prisma-composer-state', projectId: PROJECT_ID, branchId }],
      });

      const error: unknown = await check(state).catch((e: unknown) => e);

      expect((error as PrismaApiError).message).toContain(
        '1 resource(s): database "prisma-composer-state".',
      );
    });

    test('a database or a bucket never counts as one, although neither has a deployment', async () => {
      const state = newFakeState({
        databases: [
          { id: 'db-1', name: 'catalog', projectId: PROJECT_ID, branchId, logicalId: 'todo.db' },
        ],
      });

      await expect(check(state)).rejects.toBeInstanceOf(PrismaApiError);
    });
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
          latestDeploymentId: 'dep-web',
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

  test('the message names both causes and how to recover', async () => {
    const state = newFakeState({
      apps: [
        {
          id: 'app-1',
          name: 'storefront.web',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.web',
          latestDeploymentId: 'dep-web',
        },
      ],
    });

    const error: unknown = await check(state).catch((e: unknown) => e);

    const message = (error as PrismaApiError).message;
    expect(message).toContain('has no deploy state');
    expect(message).toContain('a Composer version that kept deploy state elsewhere');
    expect(message).toContain('something other than this app');
    expect(message).toContain('Delete the environment');
    expect(message).toContain('deploy again');
    expect(message).toContain('remove them or deploy into a different project');
    expect(message).not.toContain('predates');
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
          latestDeploymentId: 'dep-web',
        },
        {
          id: 'app-2',
          name: 'storefront.worker',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.worker',
          latestDeploymentId: 'dep-worker',
        },
        {
          id: 'app-3',
          name: 'storefront.jobs',
          projectId: PROJECT_ID,
          branchId,
          logicalId: 'storefront.jobs',
          latestDeploymentId: 'dep-jobs',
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
          latestDeploymentId: 'dep-web',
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
          latestDeploymentId: 'dep-web',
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
          latestDeploymentId: 'dep-web',
        },
      ],
      databases: [{ id: 'db-1', name: 'database', projectId: 'proj-other', branchId }],
    });

    await expect(check(state)).resolves.toBeUndefined();
  });
});
