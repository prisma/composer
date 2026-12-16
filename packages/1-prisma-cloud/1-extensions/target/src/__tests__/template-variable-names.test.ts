/** The template variable names saved for a service, under the real Alchemy apply engine and the real `Prisma.Deployment` provider, against a fake Management API that stores service variables. */
import { describe, expect, test } from 'bun:test';
import type { ContainerInstance } from '@internal/core/config';
import { blindCast } from '@internal/foundation/casts';
import type { ManagementApiClient } from '@internal/lowering';
import * as Prisma from '@internal/prisma-provider';
import {
  data,
  fakeManagementApi,
  page,
  runScratch,
  scratchStack,
} from '@internal/prisma-provider/testing';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import { prismaCloud } from '../control/extension.ts';
import { localTargetDescriptor } from '../local-target/descriptor.ts';
import {
  declareTemplateVariableNames,
  TemplateVariableNamesProvider,
} from '../template-variable-names.ts';

const ADDRESS = 'shop.web';
const NAMES_ID = 'shop.web.template-variable-names';

function fakePlatform() {
  const stored = new Map<string, string>();
  const deployments = new Map<string, object>();
  const creates: Record<string, string | null>[] = [];
  const savedAtCreate: unknown[] = [];
  const platform = { failStart: false, stored, creates, savedAtCreate };

  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() => {
      const route = `${method} ${path.split('?')[0]}`;
      if (route === 'GET /v1/services/app_1/variables') {
        return page(
          [...stored.keys()].map((key) => ({
            key,
            isManagedBySystem: false,
            updatedAt: '2026-12-01T00:00:00.000Z',
            source: { type: 'service', serviceId: 'app_1' },
          })),
        );
      }
      if (route === 'GET /v1/services/app_1/deployments') return page([...deployments.values()]);
      if (route === 'POST /v1/services/app_1/deployments') {
        const { variables } = blindCast<
          { variables: Record<string, string | null> },
          'the provider under test always sends variables here'
        >(body);
        creates.push(variables);
        savedAtCreate.push(savedNames());
        for (const [name, value] of Object.entries(variables)) {
          if (value === null) stored.delete(name);
          else stored.set(name, value);
        }
        const id = `dep_${creates.length}`;
        const deployment = {
          id,
          type: 'deployment',
          url: `https://api.prisma.test/v1/deployments/${id}`,
          foundryVersionId: `ver_${id}`,
          status: 'new',
          previewDomain: null,
          createdAt: '2026-12-01T00:00:00.000Z',
        };
        deployments.set(id, deployment);
        return data({ ...deployment, uploadUrl: null });
      }
      const [, id = '', action] = path.match(/^\/v1\/deployments\/([^/]+)(?:\/(.+))?$/) ?? [];
      const deployment = deployments.get(id);
      if (deployment !== undefined && action === 'start' && !platform.failStart) {
        deployments.set(id, { ...deployment, status: 'running' });
        return data({ previewDomain: null });
      }
      if (deployment !== undefined && action === 'stop') {
        deployments.set(id, { ...deployment, status: 'stopped' });
        return new Response(null, { status: 204 });
      }
      if (deployment !== undefined && action === undefined && method === 'GET') {
        return data(deployment);
      }
      if (deployment !== undefined && action === undefined && method === 'DELETE') {
        deployments.delete(id);
        return new Response(null, { status: 204 });
      }
      return Response.json({ error: { code: 'refused', message: route } }, { status: 400 });
    }),
  );
  const providers = Layer.effect(Prisma.Providers, Provider.collection([Prisma.Deployment])).pipe(
    Layer.provideMerge(Prisma.DeploymentProvider()),
    Layer.provideMerge(TemplateVariableNamesProvider()),
    Layer.provideMerge(api),
  );
  const stack = scratchStack({ providers, dev: false }, 'template-variable-names');

  const program = (variables: Record<string, string>) =>
    Effect.gen(function* () {
      const list = yield* declareTemplateVariableNames(ADDRESS, Object.keys(variables));
      yield* Prisma.Deployment(`${ADDRESS}.deployment`, {
        app: 'app_1',
        skipCodeUpload: true,
        start: true,
        variables,
        removableVariables: { prefix: 'COMPOSER_', names: list.names },
      });
    }) as Effect.Effect<void>;

  const row = (id: string) => stack.stored[stack.name]?.[stack.stage]?.[id];
  const savedNames = () => row(NAMES_ID)?.attr?.['names'];

  return {
    ...platform,
    deploy: (variables: Record<string, string>) => runScratch(stack.deploy(program(variables))),
    deployFailingToStart: async (variables: Record<string, string>) => {
      platform.failStart = true;
      const exit = await runScratch(Effect.exit(stack.deploy(program(variables))));
      platform.failStart = false;
      expect(Exit.isFailure(exit)).toBe(true);
    },
    savedNames,
    deploymentStatus: () => row(`${ADDRESS}.deployment`)?.status,
  };
}

describe('the template variable names saved for a service', () => {
  test('a first deploy saves the names it sends, before the create request', async () => {
    const { deploy, creates, savedAtCreate } = fakePlatform();

    await deploy({ WEB_URL: 'w', API_URL: 'a', COMPOSER_SHOP_WEB_PORT: '3000' });

    expect(creates).toEqual([{ WEB_URL: 'w', API_URL: 'a', COMPOSER_SHOP_WEB_PORT: '3000' }]);
    expect(savedAtCreate).toEqual([['API_URL', 'WEB_URL']]);
  });

  test('a service with no template variables has an empty list in deploy state', async () => {
    const { deploy, savedNames } = fakePlatform();

    await deploy({ COMPOSER_SHOP_WEB_PORT: '3000' });

    expect(savedNames()).toEqual([]);
  });

  test('an unchanged deploy creates no deployment and keeps the list', async () => {
    const { deploy, creates, savedNames } = fakePlatform();
    await deploy({ API_URL: 'a' });

    await deploy({ API_URL: 'a' });

    expect(creates).toHaveLength(1);
    expect(savedNames()).toEqual(['API_URL']);
  });

  test('a name sent by a deployment that failed to start is removed when the app drops it', async () => {
    const { deploy, deployFailingToStart, creates, stored, savedNames } = fakePlatform();
    await deploy({ API_URL: 'a' });
    await deployFailingToStart({ API_URL: 'a', DATABASE_URL: 'd' });
    expect([...stored.keys()]).toEqual(['API_URL', 'DATABASE_URL']);
    expect(savedNames()).toEqual(['API_URL', 'DATABASE_URL']);

    await deploy({ API_URL: 'a' });

    expect(creates.at(-1)).toEqual({ DATABASE_URL: null, API_URL: 'a' });
    expect([...stored.keys()]).toEqual(['API_URL']);
  });

  test('a first deployment that failed to start has its names removed too', async () => {
    const { deploy, deployFailingToStart, stored, deploymentStatus } = fakePlatform();
    await deployFailingToStart({ API_URL: 'a', DATABASE_URL: 'd' });
    expect(deploymentStatus()).toBe('creating');

    await deploy({ API_URL: 'a' });

    expect([...stored.keys()]).toEqual(['API_URL']);
  });

  test('names add up over several deployments that failed to start', async () => {
    const { deploy, deployFailingToStart, stored, savedNames } = fakePlatform();
    await deploy({ API_URL: 'a' });
    await deployFailingToStart({ API_URL: 'a', ONE_URL: '1' });
    await deployFailingToStart({ API_URL: 'a', TWO_URL: '2' });
    expect(savedNames()).toEqual(['API_URL', 'ONE_URL', 'TWO_URL']);

    await deploy({ API_URL: 'a' });

    expect([...stored.keys()]).toEqual(['API_URL']);
  });

  test('a removal replaces the service once, and the next unchanged deploy replaces nothing', async () => {
    const { deploy, creates, savedNames } = fakePlatform();
    await deploy({ API_URL: 'a', DATABASE_URL: 'd' });

    await deploy({ API_URL: 'a' });
    await deploy({ API_URL: 'a' });

    expect(creates).toEqual([
      { API_URL: 'a', DATABASE_URL: 'd' },
      { DATABASE_URL: null, API_URL: 'a' },
    ]);
    expect(savedNames()).toEqual(['API_URL']);
  });

  test("a user's variable survives when it takes a name Composer removed", async () => {
    const { deploy, creates, stored } = fakePlatform();
    await deploy({ API_URL: 'a', DATABASE_URL: 'd' });
    await deploy({ API_URL: 'a' });
    stored.set('DATABASE_URL', "the user's own");

    await deploy({ API_URL: 'changed' });

    expect(creates.at(-1)).toEqual({ API_URL: 'changed' });
    expect(stored.get('DATABASE_URL')).toBe("the user's own");
  });
});

describe("the extension's providers", () => {
  const container: ContainerInstance = {
    input: { appName: 'shop', environment: 'dev' },
    serialize: () => 'x',
  };

  test.each([
    [
      'live',
      () =>
        prismaCloud({ workspaceId: 'ws_1' }).providers?.({
          credentials: {
            workspaceId: 'ws_1',
            client: blindCast<ManagementApiClient, 'saving names calls no Management API'>({}),
          },
        }),
    ],
    [
      'local',
      () =>
        localTargetDescriptor().providers({
          container,
          devDir: '/nonexistent/.prisma-composer/dev/dev',
          plainVariableText: {},
          namedSecrets: {},
        }),
    ],
  ])('the %s ones save the names', async (name, makeProviders) => {
    const providers = makeProviders();
    if (providers === undefined) throw new Error('the extension declares no providers');
    const stack = scratchStack({ providers, dev: false }, `template-variable-names-${name}`);

    await runScratch(
      stack.deploy(
        declareTemplateVariableNames(ADDRESS, ['API_URL']).pipe(
          Effect.orDie,
        ) as Effect.Effect<never>,
      ),
    );

    expect(stack.stored[stack.name]?.[stack.stage]?.[NAMES_ID]).toMatchObject({
      resourceType: 'PrismaCloud.TemplateVariableNames',
      attr: { names: ['API_URL'] },
    });
  });
});
