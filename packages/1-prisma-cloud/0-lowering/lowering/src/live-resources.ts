import * as Effect from 'effect/Effect';
import type { ManagementApiClient } from './client.ts';
import { call, type PrismaApiError } from './http.ts';
import { collectPages } from './pagination.ts';

/** An app, database or bucket that exists on the platform. */
export interface LiveResource {
  readonly kind: 'app' | 'database' | 'bucket';
  readonly name: string;
  /** A deploy sets one on every row it creates; any Management API client can too. `null` on a row made in the Console, for example. */
  readonly logicalId: string | null;
}

interface ListedResource {
  readonly id: string;
  readonly name: string;
  readonly logicalId: string | null;
}

/**
 * The apps, databases and buckets of a Project, or of one Branch when
 * `branchId` is given.
 *
 * Bounded (collectPages): callers decide on what this returns, so broken
 * pagination must fail loudly, never hang or answer from a partial listing.
 * Connections are deliberately not listed — they are children of databases,
 * so the database listing already covers every Branch that has one.
 */
export const listLiveResources = (
  client: ManagementApiClient,
  projectId: string,
  branchId?: string,
): Effect.Effect<readonly LiveResource[], PrismaApiError> =>
  Effect.gen(function* () {
    const scope = branchId === undefined ? { projectId } : { projectId, branchId };
    const where = branchId === undefined ? `project ${projectId}` : `branch ${branchId}`;
    const query = (cursor: string | undefined) =>
      cursor === undefined ? scope : { ...scope, cursor };
    const apps: readonly ListedResource[] = yield* collectPages(`apps on ${where}`, (cursor) =>
      call(() => client.GET('/v1/apps', { params: { query: query(cursor) } })),
    );
    const databases: readonly ListedResource[] = yield* collectPages(
      `databases on ${where}`,
      (cursor) => call(() => client.GET('/v1/databases', { params: { query: query(cursor) } })),
    );
    const buckets: readonly ListedResource[] = yield* collectPages(
      `buckets on ${where}`,
      (cursor) => call(() => client.GET('/v1/buckets', { params: { query: query(cursor) } })),
    );
    const as = (kind: LiveResource['kind']) => (r: ListedResource) => ({
      kind,
      name: r.name,
      logicalId: r.logicalId ?? null,
    });
    return [...apps.map(as('app')), ...databases.map(as('database')), ...buckets.map(as('bucket'))];
  });

/** The region of a Project, with its databases and services on every Branch. Only the region is read when the Project has one. */
export const readProjectRegions = (client: ManagementApiClient, projectId: string) =>
  Effect.gen(function* () {
    const project = yield* call(() =>
      client.GET('/v1/projects/{id}', { params: { path: { id: projectId } } }),
    );
    const { defaultRegion } = project.data;
    if (defaultRegion !== null) return { defaultRegion, databases: [], services: [] };
    const query = (cursor: string | undefined) =>
      cursor === undefined ? { projectId } : { projectId, cursor };
    const databases = yield* collectPages(`databases of project ${projectId}`, (cursor) =>
      call(() => client.GET('/v1/databases', { params: { query: query(cursor) } })),
    );
    const services = yield* collectPages(`services of project ${projectId}`, (cursor) =>
      call(() => client.GET('/v1/services', { params: { query: query(cursor) } })),
    );
    return { defaultRegion, databases, services };
  });
