/** A `Prisma.RoutingUrl` under the local providers and the real Alchemy apply engine. */
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { ContainerInstance, LocalTargetProvidersInput } from '@internal/core/config';
import * as Prisma from '@internal/prisma-provider';
import { runScratch, scratchStack } from '@internal/prisma-provider/testing';
import type * as Effect from 'effect/Effect';
import { localTargetProviders } from '../providers.ts';

const container: ContainerInstance = {
  input: { appName: 'shop', environment: 'dev' },
  serialize: () => 'x',
};
const input: LocalTargetProvidersInput = {
  container,
  devDir: '/nonexistent/.prisma-composer/dev/dev',
  plainVariableText: {},
  namedSecrets: {},
};

/** The stack program, with the provider requirement that `localTargetProviders`' erased layer satisfies. */
const programFor = (hostname: string) =>
  Prisma.RoutingUrl('shop.site', {
    app: 'local-app',
    hostname,
    logicalId: 'shop.site',
    createDomainOwnership: true,
  }) as unknown as Effect.Effect<Prisma.RoutingUrl['Attributes']>;

describe('a RoutingUrl under the local providers', () => {
  afterEach(() => mock.restore());

  test('calls nothing, records the hostname as active with no records, and converges on a second deploy', async () => {
    const fetch = spyOn(globalThis, 'fetch');
    const options = { providers: localTargetProviders(input), dev: false };
    const stack = scratchStack(options, 'local-routing-url');

    const first = await runScratch(stack.deploy(programFor('shop.com')));
    const second = await runScratch(stack.deploy(programFor('shop.com')));

    expect(first).toMatchObject({
      routingUrlId: 'local-shop.site',
      hostname: 'shop.com',
      serviceId: 'local-app',
      logicalId: 'shop.site',
      status: 'active',
      records: [],
    });
    expect(second).toEqual(first);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a hostname change updates the same RoutingUrl, calling nothing', async () => {
    const fetch = spyOn(globalThis, 'fetch');
    const options = { providers: localTargetProviders(input), dev: false };
    const stack = scratchStack(options, 'local-routing-url-change');

    const first = await runScratch(stack.deploy(programFor('shop.com')));
    const changed = await runScratch(stack.deploy(programFor('new.shop.com')));

    expect(changed).toMatchObject({ routingUrlId: first.routingUrlId, hostname: 'new.shop.com' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
