import { Stack } from 'alchemy/Stack';
import { State } from 'alchemy/State';
import * as Context from 'effect/Context';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';

/**
 * A public URL deployed as a `Prisma.CustomDomain` whose first deploy as a
 * `Prisma.RoutingUrl` would also change its hostname or service. The
 * RoutingUrl would create a new row with no check that it can serve, then the
 * custom domain's delete would take the serving hostname out of service.
 */
export class CustomDomainMoveRefused extends Data.TaggedError('CustomDomainMoveRefused')<{
  readonly message: string;
  readonly address: string;
}> {}

/** What the code now declares for a public URL with a named hostname. */
export interface DeclaredPublicUrl {
  /** The public URL's address, which prefixes the ids of its custom domain rows: `<address>.domain.<hostname>`. */
  readonly address: string;
  readonly hostname: string;
  /** The target service's address: the id of its `Prisma.App` row. */
  readonly targetAddress: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const normalized = (hostname: string) => hostname.trim().replace(/\.$/, '').toLowerCase();

const stringField = (record: unknown, field: string): string | undefined =>
  isRecord(record) && typeof record[field] === 'string' ? record[field] : undefined;

/** A resource row's `props` and `attr` when it has the type, else undefined. Action rows have neither. */
const rowOfType = (row: unknown, resourceType: string) =>
  isRecord(row) && row['resourceType'] === resourceType
    ? { props: row['props'], attr: row['attr'] }
    : undefined;

const refuseChangedCustomDomain = (declared: DeclaredPublicUrl) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    const { name: stack, stage } = yield* Stack;
    const prefix = `${declared.address}.domain.`;
    const fqns = (yield* state.list({ stack, stage })).filter((fqn) => fqn.startsWith(prefix));
    if (fqns.length === 0) return;
    const app = rowOfType(
      yield* state.get({ stack, stage, fqn: declared.targetAddress }),
      'Prisma.App',
    );
    const serviceId = stringField(app?.attr, 'appId');
    for (const fqn of fqns) {
      const row = rowOfType(yield* state.get({ stack, stage, fqn }), 'Prisma.CustomDomain');
      if (row === undefined) continue;
      const oldHostname = stringField(row.props, 'hostname');
      const oldServiceId = stringField(row.attr, 'appId');
      if (oldHostname === undefined || oldServiceId === undefined) continue;
      const changes = [
        ...(normalized(oldHostname) === declared.hostname
          ? []
          : [`its hostname from '${oldHostname}' to '${declared.hostname}'`]),
        ...(serviceId === oldServiceId
          ? []
          : [
              `its service from '${oldServiceId}' to ${serviceId === undefined ? `'${declared.targetAddress}', which is not deployed yet` : `'${serviceId}'`}`,
            ]),
      ];
      if (changes.length === 0) continue;
      return yield* new CustomDomainMoveRefused({
        address: declared.address,
        message: `${declared.address}: this is the first deploy of this public URL since Composer moved hostnames from custom domains to RoutingUrls, and it also changes ${changes.join(' and ')}. Making both changes in one deploy would take the serving hostname out of service. Deploy once with the hostname and target it had before, then change them in a later deploy.`,
      });
    }
  });

/**
 * Refuses, before anything is applied, the first deploy of a public URL as a
 * RoutingUrl when it also changes the hostname or service its custom domain
 * had. Supplied by the live providers only: `prisma dev`'s stand-ins bind
 * nothing, so a local change is harmless.
 */
export class CustomDomainMoveCheck extends Context.Service<
  CustomDomainMoveCheck,
  { readonly refuseChangedCustomDomain: typeof refuseChangedCustomDomain }
>()('PrismaComposer/CustomDomainMoveCheck') {}

export const customDomainMoveCheck = Layer.succeed(CustomDomainMoveCheck, {
  refuseChangedCustomDomain,
});
