import * as Prisma from '@alchemy.run/prisma';
import type { LowerContext } from '@internal/core/deploy';
import type { ProjectRegion } from '@internal/lowering';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { DatabaseMigration, handOverConnection } from '../database-migration-resource.ts';
import { resourceId } from '../resource-ids.ts';
import {
  type TemplateVariable,
  templateVariableMarkerKey,
  templateVariables,
} from '../template-variables.ts';
import { objectBucket, postgresDatabase } from './declared-resources.ts';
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

/** What every deployment of a lowering waits for: the project rows, and the databases' migrations. */
export interface ProjectRows {
  readonly rows: readonly EnvRow[];
  readonly migrations: readonly Output.Output<unknown>[];
}

const declared = new WeakMap<CloudApplication, ProjectRows>();

/**
 * The project-wide rows this lowering writes for no single service, the template variables
 * (ADR-0069), and the databases' `migrate` commands. A project row reaches only the deployments
 * created after it (PRO-211), and a migration runs before any deployment changes, so every
 * deployment waits for all of them. They are declared from the graph by whichever node asks
 * first, so the order nodes lower in does not matter. The application hook runs once per
 * lowering, so its handle keys the rows of one lowering.
 */
export function projectRows(
  ctx: LowerContext,
  region: ProjectRegion | undefined,
): Effect.Effect<ProjectRows, unknown, unknown> {
  return Effect.gen(function* () {
    const application = cloudApplicationOf(ctx.application);
    const known = declared.get(application);
    if (known !== undefined) return known;
    const rows: EnvRow[] = [];
    for (const variable of templateVariables(ctx.graph)) {
      const value = yield* variableValue(ctx, region, variable);
      rows.push(yield* variableRows(ctx, variable, value));
    }
    const migrations = yield* databaseMigrations(ctx, region);
    const result = { rows, migrations };
    declared.set(application, result);
    return result;
  });
}

/** The platform may report an App's endpoint domain with or without a scheme; a URL variable always holds a full URL, with no trailing slash. */
export function fullUrl(domain: string): string {
  const url = /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
  return url.replace(/\/+$/, '');
}

function variableValue(
  { application, graph, services }: LowerContext,
  region: ProjectRegion | undefined,
  { address, name, source, output }: TemplateVariable,
): Effect.Effect<Output.Output<string>, unknown, unknown> {
  return Effect.gen(function* () {
    if (output === 'endpoint-url') {
      const provisioned = services?.get(source);
      if (provisioned === undefined || !isServiceProvisioned(provisioned)) {
        throw new Error(
          `${address}: ${name} holds the URL of "${source}", which is not a compute service of this app.`,
        );
      }
      return Output.map(endpointDomainOf(provisioned, source), fullUrl);
    }
    const node = graph.nodes.find((entry) => entry.id === source)?.node;
    const type = node?.kind === 'resource' ? node.type : undefined;
    const app = graph.root.id;
    if (type === 'raw-postgres' && (output === 'url' || output === 'pooledUrl')) {
      const database = yield* postgresDatabase({ address: source, app, application, region });
      return output === 'url' ? database.url : database.pooledUrl();
    }
    if (type === 's3' && output !== 'url' && output !== 'pooledUrl') {
      const bucket = yield* objectBucket({ address: source, app, application });
      return bucket[output];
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

const declaredMigrations = new WeakMap<CloudApplication, Map<string, Output.Output<unknown>>>();

/**
 * The migration of the `raw-postgres` database at `address`, declared once per lowering: its own
 * descriptor and every Service's wait ask for it. `undefined` when the database has no `migrate`.
 */
export function databaseMigration(
  { application, graph, opts }: Pick<LowerContext, 'application' | 'graph' | 'opts'>,
  region: ProjectRegion | undefined,
  address: string,
  node: { readonly props: Readonly<Record<string, unknown>> },
): Effect.Effect<Output.Output<unknown> | undefined, unknown, unknown> {
  return Effect.gen(function* () {
    const { migrate, dir } = node.props;
    if (migrate === undefined) return undefined;
    if (typeof migrate !== 'string' || (dir !== undefined && typeof dir !== 'string')) {
      throw new Error(`${address}: its migrate command and its folder must be text after Load.`);
    }
    const handle = cloudApplicationOf(application);
    const byAddress = declaredMigrations.get(handle) ?? new Map<string, Output.Output<unknown>>();
    declaredMigrations.set(handle, byAddress);
    const known = byAddress.get(address);
    if (known !== undefined) return known;
    const configDirectory = opts?.configDirectory;
    if (configDirectory === undefined) {
      throw new Error(
        `${address}: its migrate command runs in a folder relative to prisma.config.ts, but this deploy was not given the folder of prisma.config.ts.`,
      );
    }
    const database = yield* postgresDatabase({
      address,
      app: graph.root.id,
      application,
      region,
    });
    const migrationId = resourceId(address, 'migration');
    const connection = Output.map(
      Output.all(database.url, database.pooledUrlIfAny),
      ([url, pooled]) =>
        handOverConnection(migrationId, {
          DATABASE_URL: url,
          ...(pooled !== undefined ? { DATABASE_URL_POOLED: pooled } : {}),
        }),
    );
    const migration = yield* DatabaseMigration(migrationId, {
      address,
      command: migrate,
      dir: dir ?? '.',
      configDirectory,
      connection,
    });
    const output = Output.of(migration);
    byAddress.set(address, output);
    return output;
  });
}

/** Every `raw-postgres` database's migration. */
function databaseMigrations(
  ctx: LowerContext,
  region: ProjectRegion | undefined,
): Effect.Effect<readonly Output.Output<unknown>[], unknown, unknown> {
  return Effect.gen(function* () {
    const migrations: Output.Output<unknown>[] = [];
    for (const { id, node } of ctx.graph.nodes) {
      if (node.kind !== 'resource' || node.type !== 'raw-postgres') continue;
      const migration = yield* databaseMigration(ctx, region, id, node);
      if (migration !== undefined) migrations.push(migration);
    }
    return migrations;
  });
}
