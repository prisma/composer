import type { LowerContext } from '@internal/core/deploy';
import type { ProjectRegion } from '@internal/lowering';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { resourceId } from '../resource-ids.ts';
import { type TemplateVariable, templateVariables } from '../template-variables.ts';
import { type Declared, objectBucket, once, postgresDatabase } from './declared-resources.ts';
import { databaseMigration } from './migrate-command.ts';
import {
  cloudApplicationOf,
  type DatabaseVariable,
  endpointDomainOf,
  isServiceProvisioned,
  localVariable,
  type VariableValue,
  variableValue,
} from './shared.ts';

export interface TemplateVariableValues {
  readonly variables: Readonly<Record<string, VariableValue>>;
  /** The variables that hold a database's connection string, which are not in `variables`. Empty under `prisma dev`. */
  readonly databaseVariables: readonly DatabaseVariable[];
  /** What must be done before a deployment that uses the databases starts: each one is warm and migrated. */
  readonly databasesReady: readonly Output.Output<unknown>[];
}

/** Every template variable of the app (ADR-0069), which every template Service receives. Empty when no node of the app declares one. */
export function templateVariableValues(
  ctx: LowerContext,
  region: ProjectRegion | undefined,
): Effect.Effect<TemplateVariableValues, unknown, unknown> {
  return Effect.gen(function* () {
    const variables: Record<string, VariableValue> = {};
    const databaseVariables: DatabaseVariable[] = [];
    const databasesReady = new Set<Output.Output<unknown>>();
    const { branchless } = cloudApplicationOf(ctx.application);
    for (const variable of templateVariables(ctx.graph)) {
      const { value, migration, database } = yield* templateValueOf(ctx, region, variable);
      if (database !== undefined && !branchless) {
        databaseVariables.push({ ...database, key: variable.name });
        databasesReady.add(value);
      } else {
        variables[variable.name] = variableValue(value);
      }
      if (migration !== undefined) databasesReady.add(migration);
    }
    return { variables, databaseVariables, databasesReady: [...databasesReady] };
  });
}

const writtenLocally: Declared<true> = new WeakMap();

/**
 * Writes the template variables to `prisma dev`'s `env.json` once for the whole app, whichever
 * service asks first: if each service wrote them, removing one service would delete them for all.
 */
export function writeLocalTemplateVariables(
  ctx: LowerContext,
  region: ProjectRegion | undefined,
): Effect.Effect<true, unknown, unknown> {
  return once(
    writtenLocally,
    ctx.application,
    'template-variables',
    Effect.gen(function* () {
      for (const variable of templateVariables(ctx.graph)) {
        const { value } = yield* templateValueOf(ctx, region, variable);
        yield* localVariable(
          ctx.application,
          resourceId(variable.address, 'env', variable.name),
          variable.name,
          variableValue(value),
        );
      }
      return true as const;
    }),
  );
}

/** The platform may report an App's endpoint domain with or without a scheme; a URL variable always holds a full URL, with no trailing slash. */
export function fullUrl(domain: string): string {
  const url = /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
  return url.replace(/\/+$/, '');
}

function templateValueOf(
  ctx: LowerContext,
  region: ProjectRegion | undefined,
  { address, name, source, output }: TemplateVariable,
): Effect.Effect<
  {
    readonly value: Output.Output<string>;
    readonly migration?: Output.Output<unknown>;
    readonly database?: Omit<DatabaseVariable, 'key'>;
  },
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
      const value = output === 'url' ? database.url : database.pooledUrl();
      const endpoint = output === 'url' ? 'direct' : 'pooled';
      const migration = yield* databaseMigration(ctx, region, source, node);
      return {
        value,
        database: { address: source, databaseId: database.databaseId, endpoint },
        ...(migration === undefined ? {} : { migration }),
      };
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
