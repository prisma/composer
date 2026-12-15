/** The `public-url` node kind's descriptor: a named hostname becomes one Prisma RoutingUrl on the target service; the prisma.build strategy declares nothing. */

import type { NodeDescriptor } from '@internal/core/config';
import type { DeployedEntity, LowerContext, Lowering } from '@internal/core/deploy';
import { CustomDomainMoveCheck } from '@internal/lowering';
import * as Prisma from '@internal/prisma-provider';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { resolvedStrategy } from '../public-url.ts';
import { resourceId } from '../resource-ids.ts';

function outputString(
  outputs: Readonly<Record<string, unknown>>,
  name: string,
  address: string,
  service: string,
): string | Output.Output<string> {
  const value = outputs[name];
  if (typeof value === 'string' || Output.isOutput(value)) return value;
  throw new Error(
    `${address}: the service "${service}" its target is wired to reported no "${name}". ` +
      'A public URL on Prisma Cloud serves a compute service.',
  );
}

function targetService({ id, address, graph, lowered }: LowerContext) {
  const edge = graph.edges.find(
    (e) => e.to === id && e.input === 'target' && e.kind === 'dependency',
  );
  if (edge === undefined) throw new Error(`${address}: its target is wired to nothing.`);
  const outputs = lowered.get(edge.from) ?? {};
  return {
    address: edge.from,
    serviceId: outputString(outputs, 'serviceId', address, edge.from),
    url: outputString(outputs, 'url', address, edge.from),
  };
}

/** A public URL's hostname as the report shows it: reachable at `url` only once active, otherwise with what is still to do. */
export function routingUrlEntity(
  url: Pick<
    Prisma.RoutingUrl['Attributes'],
    'routingUrlId' | 'hostname' | 'status' | 'firstUnmetCondition' | 'setupUrl' | 'records'
  >,
): DeployedEntity {
  const details: Record<string, string> = { hostname: url.hostname, status: url.status };
  if (url.firstUnmetCondition !== null) details['firstUnmetCondition'] = url.firstUnmetCondition;
  if (url.setupUrl !== null) details['setupUrl'] = url.setupUrl;
  for (const record of url.records) details[`${record.type} ${record.name}`] = record.value;
  return {
    kind: 'public-url',
    id: url.routingUrlId,
    ...(url.status === 'active' ? { url: `https://${url.hostname}` } : {}),
    details,
  };
}

export function publicUrlDescriptor(): NodeDescriptor {
  const lowering: Lowering = (ctx) =>
    Effect.gen(function* () {
      const { address, node } = ctx;
      const strategy = resolvedStrategy(
        node.kind === 'resource' ? node.props['url'] : undefined,
        address,
      );
      const service = targetService(ctx);
      if (strategy.strategy === 'prisma-build') {
        return {
          outputs: {},
          entities: [{ kind: 'public-url', id: service.serviceId, url: service.url, details: {} }],
        };
      }
      const { hostname } = strategy;
      const check = yield* Effect.serviceOption(CustomDomainMoveCheck);
      if (Option.isSome(check)) {
        yield* check.value.refuseChangedCustomDomain({
          address,
          hostname,
          targetAddress: service.address,
        });
      }
      const url = yield* Prisma.RoutingUrl(resourceId(address), {
        app: service.serviceId,
        hostname,
        logicalId: address,
        createDomainOwnership: true,
      });
      const entity = Output.map(
        Output.all(
          url.routingUrlId,
          url.hostname,
          url.status,
          url.firstUnmetCondition,
          url.setupUrl,
          url.records,
        ),
        ([routingUrlId, hostname, status, firstUnmetCondition, setupUrl, records]) =>
          routingUrlEntity({
            routingUrlId,
            hostname,
            status,
            firstUnmetCondition,
            setupUrl,
            records,
          }),
      );
      return { outputs: {}, entities: [entity] };
    });
  return Object.assign(lowering, { kind: 'resource' as const });
}
