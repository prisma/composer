import { Stack } from 'alchemy/Stack';
import { State, type StateStoreError } from 'alchemy/State';
import * as Context from 'effect/Context';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { resourceId } from './resource-ids.ts';

export class RoutingUrlTakeoverRefused extends Data.TaggedError('RoutingUrlTakeoverRefused')<{
  readonly message: string;
  readonly address: string;
}> {}

/** What the code now declares for a public URL with a named hostname. */
export interface DeclaredPublicUrl {
  readonly address: string;
  readonly hostname: string;
  /** The address of the service the public URL targets. */
  readonly targetAddress: string;
}

interface CustomDomainRow {
  readonly hostname: string;
  readonly serviceId: string;
}

/** Refuses a RoutingUrl's takeover of a custom domain's row when the same deploy would also change its hostname or service, which would delete the serving custom domain. */
export class RoutingUrlTakeoverCheck extends Context.Service<
  RoutingUrlTakeoverCheck,
  {
    readonly refuseUnsafeTakeover: (
      declared: DeclaredPublicUrl,
    ) => Effect.Effect<void, RoutingUrlTakeoverRefused | StateStoreError, State | Stack>;
  }
>()('PrismaComposer/RoutingUrlTakeoverCheck') {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const stringField = (record: unknown, field: string): string | undefined =>
  isRecord(record) && typeof record[field] === 'string' ? record[field] : undefined;

/** A resource row's `props` and `attr` when it has the type. Action rows have neither. */
const rowOfType = (row: unknown, resourceType: string) =>
  isRecord(row) && row['resourceType'] === resourceType
    ? { props: row['props'], attr: row['attr'] }
    : undefined;

const normalized = (hostname: string) => hostname.trim().replace(/\.$/, '').toLowerCase();

interface DeployedCustomDomain extends CustomDomainRow {
  /** The address of the service it was deployed on, when a service in the deploy state has its ID. */
  readonly serviceAddress: string | undefined;
}

const deployedService = (row: DeployedCustomDomain) =>
  row.serviceAddress === undefined
    ? `'${row.serviceId}' (no service in the deploy state has this ID)`
    : `'${row.serviceAddress}'`;

const refusal = (
  declared: DeclaredPublicUrl,
  serviceId: string | undefined,
  rows: readonly DeployedCustomDomain[],
) => {
  const declaredService =
    serviceId === undefined
      ? `'${declared.targetAddress}', which is not deployed yet`
      : `'${declared.targetAddress}'`;
  const [only] = rows;
  const changes =
    rows.length === 1 && only !== undefined
      ? [
          ...(normalized(only.hostname) === declared.hostname
            ? []
            : [`its hostname from '${only.hostname}' to '${declared.hostname}'`]),
          ...(only.serviceId === serviceId
            ? []
            : [`its service from ${deployedService(only)} to ${declaredService}`]),
        ].join(' and ')
      : `its hostname or service: it was deployed with ${rows.map((row) => `'${row.hostname}' on ${deployedService(row)}`).join(', ')}, and it now declares '${declared.hostname}' on ${declaredService}`;
  return new RoutingUrlTakeoverRefused({
    address: declared.address,
    message: `${declared.address}: this is the first deploy of this public URL since Composer changed how it sets up hostnames, and it also changes ${changes}. Making both changes in one deploy would take the serving hostname out of service. Deploy once with the hostname and target it had before, then change them in a later deploy.`,
  });
};

/** The check for live deploys. It reads the deploy state, whose resource ids it lists once per deploy. */
export const routingUrlTakeoverCheck = Layer.effect(
  RoutingUrlTakeoverCheck,
  Effect.gen(function* () {
    const deployState = Effect.gen(function* () {
      const state = yield* yield* State;
      const { name: stack, stage } = yield* Stack;
      const fqns = yield* state.list({ stack, stage });
      return { fqns, rowAt: (fqn: string) => state.get({ stack, stage, fqn }) };
    });
    const cachedDeployState = yield* Effect.cached(deployState);

    const refuseUnsafeTakeover = (declared: DeclaredPublicUrl) =>
      Effect.gen(function* () {
        const { fqns, rowAt } = yield* cachedDeployState;
        const prefix = `${resourceId(declared.address, 'domain')}.`;
        const domainFqns = fqns.filter((fqn) => fqn.startsWith(prefix));
        if (domainFqns.length === 0) return;
        const rows: CustomDomainRow[] = [];
        for (const fqn of domainFqns) {
          const row = rowOfType(yield* rowAt(fqn), 'Prisma.CustomDomain');
          const hostname = stringField(row?.props, 'hostname');
          const serviceId = stringField(row?.attr, 'appId');
          if (hostname !== undefined && serviceId !== undefined) rows.push({ hostname, serviceId });
        }
        if (rows.length === 0) return;
        const app = rowOfType(yield* rowAt(resourceId(declared.targetAddress)), 'Prisma.App');
        const serviceId = stringField(app?.attr, 'appId');
        const unchanged = rows.some(
          (row) => normalized(row.hostname) === declared.hostname && row.serviceId === serviceId,
        );
        if (unchanged) return;
        const apps = yield* Effect.forEach(
          fqns,
          (fqn) =>
            Effect.map(rowAt(fqn), (row) => ({
              address: fqn,
              id: stringField(rowOfType(row, 'Prisma.App')?.attr, 'appId'),
            })),
          { concurrency: 16 },
        );
        const addressOf = new Map(
          apps.flatMap(({ address, id }) => (id === undefined ? [] : [[id, address] as const])),
        );
        const named = rows.map((row) => ({ ...row, serviceAddress: addressOf.get(row.serviceId) }));
        return yield* refusal(declared, serviceId, named);
      });

    return { refuseUnsafeTakeover };
  }),
);

/** `prisma dev`'s: its stand-ins bind nothing, so a local change is harmless. */
export const noRoutingUrlTakeoverCheck = Layer.succeed(RoutingUrlTakeoverCheck, {
  refuseUnsafeTakeover: () => Effect.void,
});
