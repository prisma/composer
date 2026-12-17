/** The variable names saved for a service, under the real Alchemy apply engine and the real `Prisma.Deployment` provider, against a fake Management API that stores service variables. */
import { describe, expect, test } from 'bun:test';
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
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import { prismaCloud } from '../control/extension.ts';
import {
  declareServiceVariableNames,
  ServiceVariableNamesProvider,
} from '../service-variable-names.ts';

const ADDRESS = 'shop.web';
/** The platform's limit, on what one create request holds and on what the service stores after it. */
const MAX_VARIABLES = 50;
const NAMES_ID = 'shop.web.service-variable-names';

function fakePlatform() {
  const stored = new Map<string, string>();
  const deployments = new Map<string, object>();
  const creates: Record<string, string | null>[] = [];
  const savedAtCreate: unknown[] = [];
  const platform = { failStart: false, refuseCreate: false, stored, creates, savedAtCreate };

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
        const sent = Object.keys(variables);
        const left = new Set([...stored.keys(), ...sent]);
        for (const name of sent) if (variables[name] === null) left.delete(name);
        if (platform.refuseCreate || sent.length > MAX_VARIABLES || left.size > MAX_VARIABLES) {
          return Response.json(
            { error: { code: 'validation-error', message: 'create refused' } },
            { status: 422 },
          );
        }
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
    Layer.provideMerge(ServiceVariableNamesProvider()),
    Layer.provideMerge(api),
  );
  const stack = scratchStack({ providers, dev: false }, 'service-variable-names');

  const program = (variables: Record<string, string>) =>
    Effect.gen(function* () {
      const list = yield* declareServiceVariableNames(ADDRESS, Object.keys(variables));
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

  const failure = async (variables: Record<string, string>) => {
    const exit = await runScratch(Effect.exit(stack.deploy(program(variables))));
    if (Exit.isSuccess(exit)) throw new Error('expected the deploy to fail');
    return Cause.pretty(exit.cause);
  };

  return {
    ...platform,
    deploy: (variables: Record<string, string>) => runScratch(stack.deploy(program(variables))),
    deployFailingToStart: async (variables: Record<string, string>) => {
      platform.failStart = true;
      const message = await failure(variables);
      platform.failStart = false;
      return message;
    },
    deployRefused: async (variables: Record<string, string>) => {
      platform.refuseCreate = true;
      const message = await failure(variables);
      platform.refuseCreate = false;
      return message;
    },
    failure,
    savedNames,
    deploymentStatus: () => row(`${ADDRESS}.deployment`)?.status,
  };
}

describe('the variable names saved for a service', () => {
  test('a first deploy saves the names it sends, before the create request', async () => {
    const { deploy, creates, savedAtCreate } = fakePlatform();

    await deploy({ WEB_URL: 'w', API_URL: 'a', COMPOSER_SHOP_WEB_PORT: '3000' });

    expect(creates).toEqual([{ WEB_URL: 'w', API_URL: 'a', COMPOSER_SHOP_WEB_PORT: '3000' }]);
    expect(savedAtCreate).toEqual([['API_URL', 'COMPOSER_SHOP_WEB_PORT', 'WEB_URL']]);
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

  test('names add up over failed deploys with changing names, and a success starts again from its own', async () => {
    const { deploy, deployFailingToStart, deployRefused, creates, stored, savedNames } =
      fakePlatform();
    await deploy({ API_URL: 'a', COMPOSER_OLD: 'o' });
    await deployFailingToStart({ API_URL: 'a', ONE_URL: '1' });
    await deployRefused({ API_URL: 'a', TWO_URL: '2' });
    await deployFailingToStart({ API_URL: 'a', THREE_URL: '3' });
    expect(savedNames()).toEqual(['API_URL', 'COMPOSER_OLD', 'ONE_URL', 'THREE_URL', 'TWO_URL']);

    await deploy({ API_URL: 'a' });

    expect(creates).toEqual([
      { API_URL: 'a', COMPOSER_OLD: 'o' },
      { COMPOSER_OLD: null, API_URL: 'a', ONE_URL: '1' },
      { ONE_URL: null, API_URL: 'a', TWO_URL: '2' },
      { ONE_URL: null, API_URL: 'a', THREE_URL: '3' },
      { THREE_URL: null, API_URL: 'a' },
    ]);
    expect([...stored.keys()]).toEqual(['API_URL']);

    await deploy({ API_URL: 'changed' });
    expect(savedNames()).toEqual(['API_URL']);
  });

  test('an app can go back to its old variables after the platform refused its new ones for being too many', async () => {
    const { deploy, failure, creates, stored, savedNames } = fakePlatform();
    const numbered = (prefix: string, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}_${i}`, 'value']));
    const before = numbered('OLD', 40);
    await deploy(before);

    expect(await failure(numbered('NEW', 15))).toContain('create refused');
    expect(savedNames()).toHaveLength(55);
    await deploy({ ...before, OLD_0: 'changed' });

    expect(creates.at(-1)).toEqual({ ...before, OLD_0: 'changed' });
    expect(stored.size).toBe(40);
  });

  test('every failed deploy after a removal says not to redeploy from Console, until one succeeds', async () => {
    const { deploy, deployFailingToStart } = fakePlatform();
    await deploy({ API_URL: 'a', DATABASE_URL: 'd' });
    const warning = 'Deploy the service successfully again before you redeploy it from Console';

    expect(await deployFailingToStart({ API_URL: 'a' })).toContain(warning);
    expect(await deployFailingToStart({ API_URL: 'a' })).toContain(warning);

    await deploy({ API_URL: 'a' });
    expect(await deployFailingToStart({ API_URL: 'b' })).not.toContain('Console');
  });

  test('a variable added by hand is left alone, unless its name starts with COMPOSER_', async () => {
    const { deploy, stored } = fakePlatform();
    await deploy({ API_URL: 'a' });
    stored
      .set('BY_HAND', "the user's own")
      .set('COMPOSER_BY_HAND', 'cannot be told from an old key');

    await deploy({ API_URL: 'changed' });

    expect([...stored.keys()]).toEqual(['API_URL', 'BY_HAND']);
  });

  test("a user's variable is deleted when the app added and dropped its name and the deploy between them sent nothing", async () => {
    const { deploy, deployRefused, stored } = fakePlatform();
    await deploy({ API_URL: 'a' });
    stored.set('DATABASE_URL', "the user's own");
    await deployRefused({ API_URL: 'a', DATABASE_URL: 'd' });
    expect(stored.get('DATABASE_URL')).toBe("the user's own");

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

test("the extension's providers save the names", async () => {
  const providers = prismaCloud({ workspaceId: 'ws_1' }).providers?.({
    credentials: {
      workspaceId: 'ws_1',
      client: blindCast<ManagementApiClient, 'saving names calls no Management API'>({}),
    },
  });
  if (providers === undefined) throw new Error('the extension declares no providers');
  const stack = scratchStack({ providers, dev: false }, 'service-variable-names-live');

  await runScratch(
    stack.deploy(
      declareServiceVariableNames(ADDRESS, ['API_URL']).pipe(Effect.orDie) as Effect.Effect<never>,
    ),
  );

  expect(stack.stored[stack.name]?.[stack.stage]?.[NAMES_ID]).toMatchObject({
    resourceType: 'PrismaCloud.ServiceVariableNames',
    attr: { names: ['API_URL'] },
  });
});
