/**
 * What the `postgres()` lowering's outputs reference, against the real Output
 * machinery and the real resource constructors (no cloud, nothing applies).
 * A consumer's environment row and triggers carry `url`, so `url` must not
 * wait for the migration, which runs on every deploy. A consumer's deployment
 * waits on every output through its `app` prop, so `migration` orders it.
 */
import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import type { LowerContext, LoweredResult } from '@internal/core/deploy';
import * as Prisma from '@internal/prisma-provider';
import * as Output from 'alchemy/Output';
import { Stack } from 'alchemy/Stack';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { postgresDescriptor } from '../descriptors/orm-postgres.ts';
import { dataContract, postgres } from '../exports/orm.ts';
import widgetContractJson from './fixtures/widget-contract/emitted/contract.json' with {
  type: 'json',
};

/** A stack the resource constructors register into; nothing ever applies it. */
const stack = { name: 'shop', stage: 'prod', resources: {}, bindings: {}, actions: {} };

const registered = <A>(effect: Effect.Effect<A, unknown, unknown>): Effect.Effect<A> =>
  effect.pipe(Effect.provideService(Stack, stack as never)) as Effect.Effect<A>;

const lowering = postgresDescriptor(() => ({
  workspaceId: 'ws_1',
  providerParams: new Map(),
}));
if (lowering.kind !== 'resource') throw new Error('postgres must lower as a resource');

const ctx = {
  id: 'shop.pndata',
  address: 'shop.pndata',
  node: postgres({
    targetRef: '@contract',
    name: 'pndata',
    contract: dataContract(widgetContractJson),
    config: path.join(import.meta.dir, 'fixtures', 'widget-contract', 'source', 'prisma.config.ts'),
  }),
  graph: { root: { id: 'shop' }, edges: [], nodes: [] },
  application: {
    projectId: 'proj-1',
    branchId: undefined,
    defaultBranchId: 'br_default',
    branchless: false,
  },
} as unknown as LowerContext;

const { outputs } = await Effect.runPromise(
  registered(lowering(ctx) as Effect.Effect<LoweredResult>),
);

describe("the postgres lowering's outputs", () => {
  test('the url comes from the database alone, not the warm-up or the migration', () => {
    expect(Object.keys(Output.upstreamAny(outputs['url']))).toEqual(['shop.pndata.connection']);
  });

  test("a consumer's environment row built from the url does not wait for the migration", () => {
    const url = outputs['url'] as Output.Output<string>;
    const row = Effect.runSync(
      registered(
        Prisma.EnvironmentVariable('shop.widgets.env.COMPOSER_SHOP_WIDGETS_DB_URL', {
          project: 'proj-1',
          class: 'production',
          key: 'COMPOSER_SHOP_WIDGETS_DB_URL',
          value: Output.map(url, Redacted.make),
        }),
      ),
    );
    expect(Object.keys(Output.upstreamAny(row.Props))).not.toContain('shop.pndata.migration');
  });

  test('the migration output references the migration, for the deployment to wait on', () => {
    expect(Object.keys(Output.upstreamAny(outputs['migration']))).toContain(
      'shop.pndata.migration',
    );
  });
});
