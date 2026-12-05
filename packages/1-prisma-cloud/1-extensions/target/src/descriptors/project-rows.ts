import * as Prisma from '@alchemy.run/prisma';
import type { LowerContext } from '@internal/core/deploy';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { resourceId } from '../resource-ids.ts';
import { type UrlVariable, urlVariableMarkerKey, urlVariables } from '../url-variable.ts';
import {
  asOwnRow,
  type CloudApplication,
  cloudApplicationOf,
  type EnvRow,
  endpointDomainOf,
  envValue,
  isServiceProvisioned,
  projectIdOf,
  variableClassAndBranch,
} from './shared.ts';

const declared = new WeakMap<CloudApplication, readonly EnvRow[]>();

/**
 * The project-wide rows this lowering writes for no single service: the URL variables of template
 * Services (ADR-0069). A project row reaches only the deployments created after it (PRO-211), so
 * every deployment waits for all of them. They are declared from the graph by whichever node asks
 * first, so the order nodes lower in does not matter. The application hook runs once per
 * lowering, so its handle keys the rows of one lowering.
 */
export function projectRows(ctx: LowerContext): Effect.Effect<readonly EnvRow[], unknown, unknown> {
  return Effect.gen(function* () {
    const application = cloudApplicationOf(ctx.application);
    const known = declared.get(application);
    if (known !== undefined) return known;
    const rows: EnvRow[] = [];
    for (const variable of urlVariables(ctx.graph)) {
      rows.push(yield* urlVariableRow(ctx, variable));
    }
    declared.set(application, rows);
    return rows;
  });
}

/** The platform may report an App's endpoint domain with or without a scheme; a URL variable always holds a full URL, with no trailing slash. */
export function fullUrl(domain: string): string {
  const url = /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
  return url.replace(/\/+$/, '');
}

function urlVariableRow(
  { application, services }: LowerContext,
  { address, name, service }: UrlVariable,
): Effect.Effect<EnvRow, unknown, unknown> {
  return Effect.gen(function* () {
    const provisioned = services?.get(service);
    if (provisioned === undefined || !isServiceProvisioned(provisioned)) {
      throw new Error(
        `${address}: ${name} holds the URL of "${service}", which is not a compute service of this app.`,
      );
    }
    const project = projectIdOf(application);
    const classAndBranch = variableClassAndBranch(application);
    const markerKey = urlVariableMarkerKey(name);
    const marker = yield* Prisma.EnvironmentVariable(resourceId(address, 'env', markerKey), {
      project,
      key: markerKey,
      value: envValue(service),
      ...classAndBranch,
    }).pipe(asOwnRow);
    // The URL row exists only once its marker does, so every URL row Composer wrote has one.
    const value = envValue(
      Output.map(
        Output.all(endpointDomainOf(provisioned, service), marker.environmentVariableId),
        ([domain]) => fullUrl(domain),
      ),
    );
    const record = yield* Prisma.EnvironmentVariable(resourceId(address, 'env', name), {
      project,
      key: name,
      value,
      ...classAndBranch,
    }).pipe(asOwnRow);
    return { record, key: name, value };
  });
}
