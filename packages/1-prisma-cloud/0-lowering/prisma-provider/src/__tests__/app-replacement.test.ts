import { expect, test } from 'bun:test';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Prisma from '../exports/index.ts';
import { data, fakeManagementApi, page } from '../testing/fake-management-api.ts';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';

const CREATED_AT = '2026-12-01T00:00:00.000Z';

const ref = (collection: string, id: string) => ({
  id,
  url: `https://api.prisma.test/v1/${collection}/${id}`,
  name: id,
});

const mainBranchOf = (projectId: string) => ({
  ...ref('branches', `${projectId}-main`),
  type: 'branch',
  gitName: 'main',
  isDefault: true,
  role: 'production',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  project: ref('projects', projectId),
});

const newApp = (id: string, request: Record<string, string>) => ({
  ...ref('services', id),
  type: 'app',
  name: String(request['displayName']),
  region: { id: 'us-east-1', name: 'US East' },
  projectId: String(request['projectId']),
  branchId: String(request['branchId']),
  latestDeploymentId: null,
  appEndpointDomain: `https://${id}.prisma.build`,
  createdAt: CREATED_AT,
  logicalId: String(request['logicalId']),
});

function platform() {
  const apps = new Map<string, ReturnType<typeof newApp>>();
  const writes: string[] = [];
  let created = 0;
  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() => {
      const url = new URL(path, 'https://api.prisma.test');
      const [, , collection, id = ''] = url.pathname.split('/');
      if (method !== 'GET') writes.push(`${method} ${url.pathname}`);
      if (collection === 'projects') return page([mainBranchOf(id)]);
      if (method === 'POST') {
        const app = newApp(`app_${++created}`, { ...Object(body) });
        apps.set(app.id, app);
        return data(app);
      }
      if (id === '') {
        const projectId = url.searchParams.get('projectId');
        return page([...apps.values()].filter((app) => app.projectId === projectId));
      }
      if (method === 'DELETE') {
        apps.delete(id);
        return new Response(null, { status: 204 });
      }
      const app = apps.get(id);
      return app
        ? data(app)
        : Response.json({ error: { code: 'not_found', message: 'gone' } }, { status: 404 });
    }),
  );
  const providers = Layer.effect(Prisma.Providers, Provider.collection([Prisma.App])).pipe(
    Layer.provideMerge(Prisma.AppProvider()),
    Layer.provideMerge(api),
  );
  return { apps, writes, providers };
}

const web = (project: string) => Prisma.App('web', { project, displayName: 'web' });

test('an App moved to another project is replaced', async () => {
  const { apps, writes, providers } = platform();
  const stack = scratchStack({ providers }, 'app-project');

  const first = await runScratch(stack.deploy(web('proj_1')));
  const second = await runScratch(stack.deploy(web('proj_2')));

  expect(second).toMatchObject({ projectId: 'proj_2' });
  expect(second.appId).not.toBe(first.appId);
  expect([...apps.values()].map((app) => app.projectId)).toEqual(['proj_2']);
  expect(writes).toEqual([
    'POST /v1/services',
    'POST /v1/services',
    `DELETE /v1/services/${first.appId}`,
  ]);
});

test('an App deleted outside the deploy stays gone until its stack is destroyed and deployed again', async () => {
  const { apps, writes, providers } = platform();
  const stack = scratchStack({ providers }, 'app-deleted-outside');
  const created = await runScratch(stack.deploy(web('proj_1')));

  apps.clear();
  writes.length = 0;
  const redeployed = await runScratch(stack.deploy(web('proj_1')));

  expect(redeployed.appId).toBe(created.appId);
  expect(writes).toEqual([]);
  expect(apps.size).toBe(0);

  await runScratch(stack.destroy());
  await runScratch(stack.deploy(web('proj_1')));
  expect(writes).toEqual(['POST /v1/services']);
});
