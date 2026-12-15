import { expect, test } from 'bun:test';
import { blindCast } from '@internal/foundation/casts';
import { Stack } from 'alchemy/Stack';
import { State } from 'alchemy/State';
import { InMemoryService } from 'alchemy/State/InMemoryState';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { CustomDomainMoveCheck, customDomainMoveCheck } from '../custom-domain-move.ts';

type Rows = NonNullable<Parameters<typeof InMemoryService>[0]>;

const row = (resourceType: string, props: object, attr: object) =>
  blindCast<
    Rows[string][string][string],
    'the check reads only resourceType, props and attr, so a row needs no other field here'
  >({ resourceType, props, attr });

const p1Rows = (withApp: boolean): Rows => ({
  shop: {
    production: {
      'shop.site.domain.shop.com': row(
        'Prisma.CustomDomain',
        { app: 'app_1', hostname: 'shop.com' },
        { customDomainId: 'dom_1', appId: 'app_1', hostname: 'shop.com' },
      ),
      ...(withApp
        ? { 'shop.web': row('Prisma.App', { project: 'proj_1' }, { appId: 'app_1' }) }
        : {}),
    },
  },
});

const check = (rows: Rows, hostname: string, targetAddress = 'shop.web') =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const service = yield* CustomDomainMoveCheck;
      yield* service.refuseChangedCustomDomain({ address: 'shop.site', hostname, targetAddress });
    }).pipe(
      Effect.provide(customDomainMoveCheck),
      Effect.provideService(State, InMemoryService(rows)),
      Effect.provideService(Stack, {
        name: 'shop',
        stage: 'production',
        resources: {},
        bindings: {},
        actions: {},
      }),
    ),
  );

const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? String(exit.cause) : 'succeeded';

test('passes when the hostname and service are unchanged, or when no custom domain is in state', async () => {
  expect(Exit.isSuccess(await check(p1Rows(true), 'shop.com'))).toBe(true);
  expect(Exit.isSuccess(await check({}, 'new.shop.com'))).toBe(true);
});

test('refuses a hostname change, naming the address and both hostnames', async () => {
  const failure = failureOf(await check(p1Rows(true), 'new.shop.com'));

  expect(failure).toContain(
    "shop.site: this is the first deploy of this public URL since Composer moved hostnames from custom domains to RoutingUrls, and it also changes its hostname from 'shop.com' to 'new.shop.com'.",
  );
  expect(failure).not.toContain('its service');
});

test('a target with no App in state counts as a service change', async () => {
  const failure = failureOf(await check(p1Rows(false), 'shop.com'));

  expect(failure).toContain("its service from 'app_1' to 'shop.web', which is not deployed yet");
});
