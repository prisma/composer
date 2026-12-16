/** The check that refuses an unsafe first deploy of a public URL as a RoutingUrl, alone and as the extension's providers supply it. */
import { describe, expect, test } from 'bun:test';
import type { ContainerInstance } from '@internal/core/config';
import { blindCast } from '@internal/foundation/casts';
import type { ManagementApiClient } from '@internal/lowering';
import { runScratch, scratchStack } from '@internal/prisma-provider/testing';
import { Stack } from 'alchemy/Stack';
import { State } from 'alchemy/State';
import { InMemoryService } from 'alchemy/State/InMemoryState';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import type * as Layer from 'effect/Layer';
import { prismaCloud } from '../control/extension.ts';
import { localTargetDescriptor } from '../local-target/descriptor.ts';
import { RoutingUrlTakeoverCheck, routingUrlTakeoverCheck } from '../routing-url-takeover.ts';

type Rows = NonNullable<Parameters<typeof InMemoryService>[0]>;
type Row = Rows[string][string][string];

const row = (resourceType: string, props: object, attr: object) =>
  blindCast<
    Row,
    'the check reads only resourceType, props and attr, and a plan reads bindings, so a row needs no other field here'
  >({ resourceType, props, attr, bindings: [] });

const customDomain = (hostname: string, appId = 'app_1') =>
  row(
    'Prisma.CustomDomain',
    { app: appId, hostname },
    { customDomainId: 'dom_1', appId, hostname },
  );

const app = (appId: string) => row('Prisma.App', { project: 'proj_1' }, { appId });

const STACK = 'shop';
const STAGE = 'production';

const rowsOf = (rows: Record<string, Row>): Rows => ({ [STACK]: { [STAGE]: rows } });

const withApp = (rows: Record<string, Row>) => rowsOf({ ...rows, 'shop.web': app('app_1') });

function check(rows: Rows, declared: readonly { address: string; hostname: string }[]) {
  let lists = 0;
  const state = Effect.map(InMemoryService(rows), (service) => ({
    ...service,
    list: (request: Parameters<typeof service.list>[0]) => {
      lists += 1;
      return service.list(request);
    },
  }));
  return Effect.runPromiseExit(
    Effect.gen(function* () {
      const service = yield* RoutingUrlTakeoverCheck;
      for (const url of declared) {
        yield* service.refuseUnsafeTakeover({ ...url, targetAddress: 'shop.web' });
      }
    }).pipe(
      Effect.provide(routingUrlTakeoverCheck),
      Effect.provideService(State, state),
      Effect.provideService(Stack, {
        name: STACK,
        stage: STAGE,
        resources: {},
        bindings: {},
        actions: {},
      }),
    ),
  ).then((exit) => ({ exit, lists }));
}

const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? String(exit.cause) : 'succeeded';

const site = (hostname: string) => [{ address: 'shop.site', hostname }];

describe('the RoutingUrl takeover check', () => {
  test('passes when the hostname and service are unchanged, or when no custom domain is in state', async () => {
    expect(
      Exit.isSuccess(
        (
          await check(
            withApp({ 'shop.site.domain.shop.com': customDomain('shop.com') }),
            site('shop.com'),
          )
        ).exit,
      ),
    ).toBe(true);
    expect(Exit.isSuccess((await check(withApp({}), site('new.shop.com'))).exit)).toBe(true);
  });

  test('refuses a hostname change, naming the address and both hostnames', async () => {
    const { exit } = await check(
      withApp({ 'shop.site.domain.shop.com': customDomain('shop.com') }),
      site('new.shop.com'),
    );

    expect(failureOf(exit)).toContain(
      "shop.site: this is the first deploy of this public URL since Composer changed how it sets up hostnames, and it also changes its hostname from 'shop.com' to 'new.shop.com'.",
    );
    expect(failureOf(exit)).not.toContain('its service');
  });

  test('a target with no App in state counts as a service change', async () => {
    const { exit } = await check(
      rowsOf({ 'shop.site.domain.shop.com': customDomain('shop.com') }),
      site('shop.com'),
    );

    expect(failureOf(exit)).toContain(
      "its service from 'app_1' (no service in the deploy state has this ID) to 'shop.web', which is not deployed yet",
    );
  });

  test('names a service change by the addresses of both services', async () => {
    const { exit } = await check(
      withApp({
        'shop.site.domain.shop.com': customDomain('shop.com', 'app_2'),
        'shop.api': app('app_2'),
      }),
      site('shop.com'),
    );

    expect(failureOf(exit)).toContain("its service from 'shop.api' to 'shop.web'.");
    expect(failureOf(exit)).not.toContain('app_');
  });

  test('passes when one of several custom domains under the address matches, as a hostname change left half done does', async () => {
    const rows = withApp({
      'shop.site.domain.old.shop.com': customDomain('old.shop.com'),
      'shop.site.domain.shop.com': customDomain('shop.com'),
    });

    expect(Exit.isSuccess((await check(rows, site('shop.com'))).exit)).toBe(true);
    const refused = failureOf((await check(rows, site('www.shop.com'))).exit);
    expect(refused).toContain(
      "it was deployed with 'old.shop.com' on 'shop.web', 'shop.com' on 'shop.web'",
    );
    expect(refused).toContain("it now declares 'www.shop.com' on 'shop.web'");
  });

  test('lists the deploy state again each time its layer is built, which each deploy does', async () => {
    const rows = withApp({});
    const stackService = { name: STACK, stage: STAGE, resources: {}, bindings: {}, actions: {} };
    const build = () =>
      Effect.runPromiseExit(
        Effect.gen(function* () {
          const service = yield* RoutingUrlTakeoverCheck;
          yield* service.refuseUnsafeTakeover({
            address: 'shop.site',
            hostname: 'new.shop.com',
            targetAddress: 'shop.web',
          });
        }).pipe(
          Effect.provide(routingUrlTakeoverCheck),
          Effect.provideService(State, InMemoryService(rows)),
          Effect.provideService(Stack, stackService),
        ),
      );

    expect(Exit.isSuccess(await build())).toBe(true);
    const stage = rows[STACK]?.[STAGE];
    if (stage === undefined) throw new Error('no stage');
    stage['shop.site.domain.shop.com'] = customDomain('shop.com');

    expect(failureOf(await build())).toContain('RoutingUrlTakeoverRefused');
  });

  test('lists the deploy state once per deploy, however many public URLs it checks', async () => {
    const { exit, lists } = await check(withApp({}), [
      { address: 'shop.site', hostname: 'shop.com' },
      { address: 'shop.www', hostname: 'www.shop.com' },
    ]);

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(lists).toBe(1);
  });
});

describe("the extension's providers", () => {
  const container: ContainerInstance = {
    input: { appName: 'shop', environment: 'dev' },
    serialize: () => 'x',
  };
  const takeover = Effect.gen(function* () {
    const service = yield* RoutingUrlTakeoverCheck;
    yield* service.refuseUnsafeTakeover({
      address: 'shop.site',
      hostname: 'new.shop.com',
      targetAddress: 'shop.web',
    });
  }) as unknown as Effect.Effect<void>;

  /** A scratch stack whose state already holds a custom domain for `shop.site` on `shop.com`. The tests only plan, which runs the program. */
  function stackOf(providers: Layer.Layer<never>, name: string) {
    const stack = scratchStack({ providers, dev: false }, name);
    stack.stored[stack.name] = {
      [stack.stage]: {
        'shop.site.domain.shop.com': customDomain('shop.com'),
        'shop.web': app('app_1'),
      },
    };
    return stack;
  }

  test('a live deploy runs the check', async () => {
    const live = prismaCloud({ workspaceId: 'ws_1' }).providers;
    if (live === undefined) throw new Error('the extension declares no providers');
    const providers = live({
      credentials: {
        workspaceId: 'ws_1',
        client: blindCast<ManagementApiClient, 'the check calls no Management API'>({}),
      },
    });
    const stack = stackOf(providers, 'takeover-live');

    const exit = await runScratch(Effect.exit(stack.plan(takeover)));

    expect(failureOf(exit)).toContain('RoutingUrlTakeoverRefused');
  });

  test('prisma dev does not', async () => {
    const providers = localTargetDescriptor().providers({
      container,
      devDir: '/nonexistent/.prisma-composer/dev/dev',
      plainVariableText: {},
      namedSecrets: {},
    });
    const stack = stackOf(providers, 'takeover-local');

    const exit = await runScratch(Effect.exit(stack.plan(takeover)));

    expect(failureOf(exit)).toBe('succeeded');
  });
});
