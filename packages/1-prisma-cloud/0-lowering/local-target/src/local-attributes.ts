/**
 * Shared helpers for the attributes every local provider
 * returns — one implementation, so the compute and postgres families cannot
 * drift on the `'local'` project fallback or the timestamp.
 */

import * as Predicate from 'effect/Predicate';

/** The fixed `createdAt`/`updatedAt` local providers stamp: local dev has no meaningful creation time. */
export const DEV_TIMESTAMP = '1970-01-01T00:00:00.000Z';

/** Reads a project id from a resource's `project` input: a plain string or a resolved `Prisma.Project` attributes record. */
export function projectIdOfInput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Predicate.isObject(value) && typeof value['projectId'] === 'string') {
    return value['projectId'];
  }
  return 'local';
}

/** Reads an app id from a resource's `app` input: a plain string or a resolved `Prisma.App` attributes record. */
export function appIdOfInput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Predicate.isObject(value) && typeof value['appId'] === 'string') return value['appId'];
  return 'local';
}
