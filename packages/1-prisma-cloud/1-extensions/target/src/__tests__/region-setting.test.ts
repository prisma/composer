/** Where the region came from, in the error a deploy with another region stops with, as the extension's providers supply it. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { blindCast } from '@internal/foundation/casts';
import type { ManagementApiClient } from '@internal/lowering';
import * as Prisma from '@internal/prisma-provider';
import { runScratch, scratchStack } from '@internal/prisma-provider/testing';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { type PrismaCloudOptions, prismaCloud } from '../control/extension.ts';

const previous = process.env['PRISMA_REGION'];

beforeEach(() => {
  process.env['PRISMA_REGION'] = 'eu-west-3';
});

afterEach(() => {
  if (previous === undefined) delete process.env['PRISMA_REGION'];
  else process.env['PRISMA_REGION'] = previous;
});

/** Plans the service `shop.web`, which is live in us-east-1, in eu-west-3. */
async function planElsewhere(options: PrismaCloudOptions): Promise<string> {
  const providers = prismaCloud({ workspaceId: 'ws_1', ...options }).providers?.({
    credentials: {
      workspaceId: 'ws_1',
      client: blindCast<ManagementApiClient, 'the plan stops before it calls the API'>({}),
    },
  });
  if (providers === undefined) throw new Error('the extension declares no providers');
  const stack = scratchStack({ providers, dev: false }, 'region-setting');
  stack.stored[stack.name] = {
    [stack.stage]: {
      'shop.web': blindCast<
        NonNullable<(typeof stack.stored)[string][string]>[string],
        'a plan reads no other field of the row'
      >({
        resourceType: 'Prisma.App',
        fqn: 'shop.web',
        logicalId: 'shop.web',
        instanceId: 'ffffffffffffffffffffffffffffffff',
        status: 'created',
        props: { project: 'proj_1', regionId: 'us-east-1' },
        attr: { appId: 'app_1', projectId: 'proj_1', regionId: 'us-east-1' },
        bindings: [],
        downstream: [],
      }),
    },
  };
  const web = Prisma.App('shop.web', { project: 'proj_1', regionId: 'eu-west-3' });
  const exit = await runScratch(
    Effect.exit(stack.plan(blindCast<Effect.Effect<void>, 'the providers above supply it'>(web))),
  );
  return Exit.isFailure(exit) ? String(exit.cause) : 'succeeded';
}

test('PRISMA_REGION is named, with where it can come from', async () => {
  expect(await planElsewhere({})).toContain(
    "The service 'shop.web' is in region 'us-east-1', but the environment variable PRISMA_REGION asks for 'eu-west-3'. A service can't move to another region, so the deploy stopped before it changed anything. Run the same command again without PRISMA_REGION: everything that exists then keeps its region. The variable can come from your shell, an .env file or a CI workflow.",
  );
});

test('the option is named when it is set, because it wins over the variable', async () => {
  expect(await planElsewhere({ region: 'eu-west-3' })).toContain(
    "but the `region` option of prismaCloud() asks for 'eu-west-3'. A service can't move to another region, so the deploy stopped before it changed anything. Remove the option from prisma.config.ts and run the same command again: everything that exists then keeps its region.",
  );
});
