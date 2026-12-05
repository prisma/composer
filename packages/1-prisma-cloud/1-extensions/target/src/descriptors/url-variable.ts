import * as Prisma from '@alchemy.run/prisma';
import type { NodeDescriptor } from '@internal/core/config';
import type { Lowering } from '@internal/core/deploy';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { resourceId } from '../resource-ids.ts';
import { publishedServiceAddress, urlVariableMarkerKey } from '../url-variable.ts';
import { endpointDomainOf, envValue, isComputeProvisioned } from './compute.ts';
import { asOwnRow, projectIdOf, projectRowsOf, variableClassAndBranch } from './shared.ts';

export function urlVariableDescriptor(): NodeDescriptor {
  const lowering: Lowering = ({ address, application, node, services }) =>
    Effect.gen(function* () {
      const props = node.kind === 'resource' ? node.props : undefined;
      const name = props?.['name'];
      const service = props?.['service'];
      if (typeof name !== 'string' || typeof service !== 'string') {
        throw new Error(`${address}: a URL variable needs a name and a service.`);
      }
      const serviceAddress = publishedServiceAddress(address, service);
      const provisioned = services?.get(serviceAddress);
      if (provisioned === undefined || !isComputeProvisioned(provisioned)) {
        throw new Error(
          `${address}: ${name} holds the URL of "${serviceAddress}", which is not a compute service of this app.`,
        );
      }
      const project = projectIdOf(application);
      const classAndBranch = variableClassAndBranch(application);
      const markerKey = urlVariableMarkerKey(name);
      const marker = yield* Prisma.EnvironmentVariable(resourceId(address, 'env', markerKey), {
        project,
        key: markerKey,
        value: envValue(serviceAddress),
        ...classAndBranch,
      }).pipe(asOwnRow);
      // The URL row exists only once its marker does, so every URL row Composer wrote has one.
      const value = envValue(
        Output.map(
          Output.all(endpointDomainOf(provisioned, serviceAddress), marker.environmentVariableId),
          ([domain]) => domain,
        ),
      );
      const record = yield* Prisma.EnvironmentVariable(resourceId(address, 'env', name), {
        project,
        key: name,
        value,
        ...classAndBranch,
      }).pipe(asOwnRow);
      projectRowsOf(application).add({ record, key: name, value }, address);
      return { outputs: {}, entities: [] };
    });
  return Object.assign(lowering, { kind: 'resource' as const });
}
