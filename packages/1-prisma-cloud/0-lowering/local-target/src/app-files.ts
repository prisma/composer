/**
 * The files `prisma dev` keeps for one app in one environment, in
 * `<devDir>/apps/<app>/`: its environment variable values, its fingerprint key
 * and its unpacked artifacts. Its buckets' objects are in `buckets/<app>/`
 * beside it. Several apps can run from one directory at once, each in its own
 * process, so they share no file here (ADR-0052).
 */
import * as path from 'node:path';
import { createStore, type DevStore } from './dev-store.ts';
import type { AppScope } from './emulator-instances.ts';

/** Holds a folder per app, so that an app's name never collides with another entry of the environment's folder. */
export const APPS_DIR = 'apps';

export function appFilesDir(scope: Pick<AppScope, 'devDir' | 'app'>): string {
  return path.join(scope.devDir, APPS_DIR, scope.app);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === 'string')
  );
}

/** The app's `env.json`: every `EnvironmentVariable` of the app, key → value. Last write wins. */
export function envStore(
  scope: Pick<AppScope, 'devDir' | 'app'>,
): DevStore<Record<string, string>> {
  return createStore(path.join(appFilesDir(scope), 'env.json'), isStringRecord, {});
}

/** Where the app's artifact with this hash is unpacked, which is also its service's working directory. */
export function artifactDirOf(
  scope: Pick<AppScope, 'devDir' | 'app'>,
  artifactHash: string,
): string {
  return path.join(appFilesDir(scope), 'artifacts', artifactHash);
}
