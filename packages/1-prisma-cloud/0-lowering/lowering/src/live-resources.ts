import * as Effect from 'effect/Effect';
import type { ManagementApiClient } from './client.ts';
import { call, type PrismaApiError } from './http.ts';
import { collectPages } from './pagination.ts';

/** An app, database or bucket that exists on the platform. */
export interface LiveResource {
  readonly kind: 'app' | 'database' | 'bucket';
  readonly id: string;
  readonly name: string;
  /** A deploy sets one on every row it creates; any Management API client can too. `null` on a row made in the Console, for example. */
  readonly logicalId: string | null;
  /** An app's live deployment, which a promotion sets. `null` on an app with no live deployment, and on a database or bucket. */
  readonly latestDeploymentId: string | null;
}

interface ListedResource {
  readonly id: string;
  readonly name: string;
  readonly logicalId: string | null;
  readonly latestDeploymentId?: string | null;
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
      id: r.id,
      name: r.name,
      logicalId: r.logicalId ?? null,
      latestDeploymentId: r.latestDeploymentId ?? null,
    });
    return [...apps.map(as('app')), ...databases.map(as('database')), ...buckets.map(as('bucket'))];
  });
