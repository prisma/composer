import type { LocalTargetProvidersInput } from '@internal/core/config';
import { type RoutingUrl, RoutingUrlResources } from '@internal/prisma-provider';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import type * as Layer from 'effect/Layer';
import { appIdOfInput } from './local-attributes.ts';

const [RoutingUrlRow] = RoutingUrlResources;

/** `RoutingUrl` → nothing: local dev serves each service on its local URL and calls no platform. */
export function LocalRoutingUrlProvider(
  _input: LocalTargetProvidersInput,
): Layer.Layer<Provider.Provider<RoutingUrl>> {
  const service: Provider.ProviderService<RoutingUrl> = {
    list: () => Effect.succeed([]),
    reconcile: ({ id, news }) =>
      Effect.succeed({
        routingUrlId: `local-${id}`,
        branchId: 'local',
        serviceId: appIdOfInput(news.app),
        hostname: news.hostname,
        logicalId: news.logicalId ?? id,
        status: 'active',
        state: 'active',
        conditions: {
          ownershipVerified: 'met',
          servicePresent: 'met',
          liveDeployment: 'met',
          dnsPointsAtSwitchboard: 'met',
          customDomainBound: 'met',
          certificateActive: 'met',
        },
        firstUnmetCondition: null,
        records: [],
        ownershipExpiry: null,
        heldBy: null,
        customDomainSyncError: null,
        certificateFailureReason: null,
        setupUrl: null,
      } satisfies RoutingUrl['Attributes']),
    delete: () => Effect.void,
    read: ({ output }) => Effect.succeed(output),
  };
  return Provider.effect(RoutingUrlRow, Effect.succeed(service));
}
