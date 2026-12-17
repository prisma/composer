/** The `ServiceVariableNames` Alchemy resource: the names of the variables that Composer may have stored on one service. */
import { Resource } from 'alchemy';
import * as Provider from 'alchemy/Provider';
import { Stack } from 'alchemy/Stack';
import { isActionState, State } from 'alchemy/State';
import * as Effect from 'effect/Effect';
import { resourceId } from './resource-ids.ts';

export interface ServiceVariableNamesProps {
  readonly names: readonly string[];
}

export type ServiceVariableNames = Resource<
  'PrismaCloud.ServiceVariableNames',
  ServiceVariableNamesProps,
  ServiceVariableNamesProps
>;

const ServiceVariableNames = Resource<ServiceVariableNames>('PrismaCloud.ServiceVariableNames');

const serviceVariableNamesProviderService: Provider.ProviderService<ServiceVariableNames> = {
  list: () => Effect.succeed([]),
  reconcile: ({ news }) => Effect.succeed({ names: news.names }),
  delete: () => Effect.void,
};

export const ServiceVariableNamesProvider = () =>
  Provider.effect(ServiceVariableNames, Effect.succeed(serviceVariableNamesProviderService));

const namesIn = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [];

/**
 * Declares the names for the service at `address`, whose next deployment is about to be sent
 * `sending`. A deployment reads `names` from the result, so that they are saved before its create
 * request. They are worked out here, before Alchemy plans, because applying a plan marks a
 * deployment as being replaced, and then a success can no longer be told from a failure.
 */
export const declareServiceVariableNames = (address: string, sending: readonly string[]) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    const { name: stack, stage } = yield* Stack;
    const savedResource = (fqn: string) =>
      Effect.map(state.get({ stack, stage, fqn }), (row) => (isActionState(row) ? undefined : row));

    const id = resourceId(address, 'service-variable-names');
    const deployment = yield* savedResource(resourceId(address, 'deployment'));
    const succeeded =
      deployment !== undefined &&
      deployment.status !== 'creating' &&
      deployment.status !== 'replacing';
    const stored = succeeded
      ? deployment.attr?.['variableNames']
      : (yield* savedResource(id))?.props?.['names'];
    const names = [...new Set([...namesIn(stored), ...sending])].sort();
    return yield* ServiceVariableNames(id, { names });
  });
