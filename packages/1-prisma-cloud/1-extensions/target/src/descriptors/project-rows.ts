import * as Prisma from '@alchemy.run/prisma';
import type { LowerContext } from '@internal/core/deploy';
import type { ProjectRegion } from '@internal/lowering';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { resourceId } from '../resource-ids.ts';
import {
  type TemplateVariable,
  templateVariableMarkerKey,
  templateVariables,
} from '../template-variables.ts';
import { type Declared, objectBucket, once, postgresDatabase } from './declared-resources.ts';
import { databaseMigration } from './migrate-command.ts';
import {
  asOwnRow,
  type EnvRow,
  endpointDomainOf,
  envValue,
  isServiceProvisioned,
  projectIdOf,
  variableClassAndBranch,
} from './shared.ts';

/** A template variable's row, and the migration of the database whose connection string it holds. */
export interface TemplateRow extends EnvRow {
  readonly migration: Output.Output<unknown> | undefined;
}

/**
 * The template variables (ADR-0069): project rows that belong to no single service and reach
 * every deployment, but only those created after them (PRO-211), so every deployment waits for
 * them. They are declared once per lowering, by whichever node asks first.
 */
export function projectRows(
  ctx: LowerContext,
  region: ProjectRegion | undefined,
): Effect.Effect<readonly TemplateRow[], unknown, unknown> {
  return once(
    declaredRows,
    ctx.application,
    'rows',
    Effect.gen(function* () {
      const rows: TemplateRow[] = [];
      for (const variable of templateVariables(ctx.graph)) {
        const { value, migration } = yield* variableValue(ctx, region, variable);
        rows.push({ ...(yield* variableRows(ctx, variable, value)), migration });
      }
      return rows;
    }),
  );
}

const declaredRows: Declared<readonly TemplateRow[]> = new WeakMap();

/** The platform may report an App's endpoint domain with or without a scheme; a URL variable always holds a full URL, with no trailing slash. */
export function fullUrl(domain: string): string {
  const url = /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
  return url.replace(/\/+$/, '');
}

function variableValue(
  ctx: LowerContext,
  region: ProjectRegion | undefined,
  { address, name, source, output }: TemplateVariable,
): Effect.Effect<
  { readonly value: Output.Output<string>; readonly migration?: Output.Output<unknown> },
  unknown,
  unknown
> {
  const { application, graph, services } = ctx;
  return Effect.gen(function* () {
    if (output === 'endpoint-url') {
      const provisioned = services?.get(source);
      if (provisioned === undefined || !isServiceProvisioned(provisioned)) {
        throw new Error(
          `${address}: ${name} holds the URL of "${source}", which is not a compute service of this app.`,
        );
      }
      return { value: Output.map(endpointDomainOf(provisioned, source), fullUrl) };
    }
    const node = graph.nodes.find((entry) => entry.id === source)?.node;
    const type = node?.kind === 'resource' ? node.type : undefined;
    const app = graph.root.id;
    if (
      node?.kind === 'resource' &&
      type === 'raw-postgres' &&
      (output === 'url' || output === 'pooledUrl')
    ) {
      const database = yield* postgresDatabase({ address: source, app, application, region });
      // The emulator has no pooler; Services still read a pooled string.
      const value =
        output === 'url'
          ? database.url
          : Output.map(
              Output.all(database.url, database.pooledUrl),
              ([url, pooled]) => pooled ?? url,
            );
      const migration = yield* databaseMigration(ctx, region, source, node);
      return migration === undefined ? { value } : { value, migration };
    }
    if (type === 's3' && output !== 'pooledUrl') {
      const bucket = yield* objectBucket({ address: source, app, application });
      return { value: output === 'url' ? bucket.endpoint : bucket[output] };
    }
    throw new Error(
      `${address}: ${name} holds the ${output} of "${source}", which is not a database or bucket of this app that has one.`,
    );
  });
}

/** The variable's marker row, then its own row, which exists only once its marker does, so every row Composer wrote has one. */
function variableRows(
  { application }: LowerContext,
  { address, name, source }: TemplateVariable,
  value: Output.Output<string>,
): Effect.Effect<EnvRow, unknown, unknown> {
  return Effect.gen(function* () {
    const project = projectIdOf(application);
    const classAndBranch = variableClassAndBranch(application);
    const markerKey = templateVariableMarkerKey(name);
    const marker = yield* Prisma.EnvironmentVariable(resourceId(address, 'env', markerKey), {
      project,
      key: markerKey,
      value: envValue(source),
      ...classAndBranch,
    }).pipe(asOwnRow);
    const written = envValue(
      Output.map(Output.all(value, marker.environmentVariableId), ([text]) => text),
    );
    const record = yield* Prisma.EnvironmentVariable(resourceId(address, 'env', name), {
      project,
      key: name,
      value: written,
      ...classAndBranch,
    }).pipe(asOwnRow);
    return { record, key: name, value: written };
  });
}
