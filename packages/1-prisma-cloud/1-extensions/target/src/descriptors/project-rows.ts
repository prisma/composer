import * as Prisma from '@alchemy.run/prisma';
import type { LowerContext } from '@internal/core/deploy';
import type { ProjectRegion } from '@internal/lowering';
import { isCommandsBuild } from '@internal/lowering/compute';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { handOverVariables, Release } from '../release-resource.ts';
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

/** What every deployment of a lowering waits for: the project rows, and the template Services' releases. */
export interface ProjectRows {
  readonly rows: readonly EnvRow[];
  readonly releases: readonly Output.Output<unknown>[];
}

const declared = new WeakMap<CloudApplication, ProjectRows>();

/**
 * The project-wide rows this lowering writes for no single service: the template variables
 * (ADR-0069), and the template Services' release commands. A project row reaches only the
 * deployments created after it (PRO-211), and a release runs before any deployment changes, so
 * every deployment waits for all of them. They are declared from the graph by whichever node asks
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
    const values: Record<string, Output.Output<string>> = {};
    for (const variable of templateVariables(ctx.graph)) {
      const value = yield* variableValue(ctx, region, variable);
      values[variable.name] = value;
      rows.push(yield* variableRows(ctx, variable, value));
    }
    const releases = yield* templateReleases(ctx, values);
    const result = { rows, releases };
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

/** Each template Service's release command, run with every template variable once all of them have values. */
function templateReleases(
  { graph, opts }: LowerContext,
  values: Readonly<Record<string, Output.Output<string>>>,
): Effect.Effect<readonly Output.Output<unknown>[], unknown, unknown> {
  return Effect.gen(function* () {
    const releases: Output.Output<unknown>[] = [];
    const names = Object.keys(values);
    const texts = Object.values(values);
    for (const { id, node } of graph.nodes) {
      if (node.kind !== 'service' || node.build === undefined) continue;
      if (!isCommandsBuild(node.build) || node.build.release === undefined) continue;
      const { configDirectory } = opts;
      if (configDirectory === undefined) {
        throw new Error(
          `${id}: its release command runs in its folder, which is relative to prisma.config.ts, but this deploy was not given the folder of prisma.config.ts.`,
        );
      }
      const releaseId = resourceId(id, 'release');
      const variables = Output.map(Output.all(...texts), (resolved) =>
        handOverVariables(
          releaseId,
          Object.fromEntries(
            names.flatMap((name, index) => {
              const text = resolved[index];
              return text === undefined ? [] : [[name, text]];
            }),
          ),
        ),
      );
      const release = yield* Release(releaseId, {
        address: id,
        command: node.build.release,
        dir: node.build.dir,
        configDirectory,
        variables,
      });
      releases.push(Output.of(release));
    }
    return releases;
  });
}
