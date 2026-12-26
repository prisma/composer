/**
 * The fs-touching half of `--fresh` teardown (local-dev spec § 5,
 * ADR-0041 D12). The target extension's `dev/teardown.ts` orchestrates
 * (which app, which emulator clients); this module owns the actual
 * filesystem operations, so the extension's own source stays free of
 * `node:`/`bun:` imports (its invariant 5). Emulator instances are not
 * removed here: the extension deletes them through the directory's record.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEV_ENVIRONMENT_NAME_FILE } from '@internal/core/config';
import { APPS_DIR, appFilesDir } from './app-files.ts';
import { BUCKETS_DIR } from './bucket.ts';
import {
  type AppScope,
  EMULATOR_INSTANCES_FILE,
  readEmulatorInstances,
} from './emulator-instances.ts';

/** `fs.rm(..., { recursive: true, force: true })` for every given path — tolerates absence. */
export function removeLocalPaths(paths: readonly string[]): void {
  for (const target of paths) fs.rmSync(target, { recursive: true, force: true });
}

/**
 * Removes one Alchemy stage's local state: the files directly in its folder,
 * then the folder once it is empty. Alchemy keeps the stage `feature/x` in
 * `feature/`'s folder, so a subfolder is another stage's and stays.
 */
export function removeAlchemyStage(stageDir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(stageDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) fs.rmSync(path.join(stageDir, entry.name), { force: true });
  }
  if (entries.every((entry) => !entry.isDirectory())) fs.rmdirSync(stageDir);
}

/** What an environment's folder holds in this release. Anything else in it is from an earlier one. */
const CURRENT_ENTRIES: ReadonlySet<string> = new Set([
  DEV_ENVIRONMENT_NAME_FILE,
  EMULATOR_INSTANCES_FILE,
  APPS_DIR,
  BUCKETS_DIR,
]);

/**
 * Removes the app's own files for `--fresh`: its folder and its buckets'
 * objects. Other apps' files always stay, also those of an app the record does
 * not hold yet. Earlier releases shared some files between the apps of an
 * environment. Nothing says whose they are, so they go only when the record
 * holds no other app.
 */
export async function removeAppDevState(scope: Pick<AppScope, 'devDir' | 'app'>): Promise<void> {
  const { devDir, app } = scope;
  removeLocalPaths([appFilesDir(scope), path.join(devDir, BUCKETS_DIR, app)]);

  const recorded = Object.keys((await readEmulatorInstances(devDir))?.apps ?? {});
  if (recorded.some((other) => other !== app)) return;
  let entries: string[];
  try {
    entries = fs.readdirSync(devDir);
  } catch {
    return;
  }
  removeLocalPaths(
    entries.filter((entry) => !CURRENT_ENTRIES.has(entry)).map((entry) => path.join(devDir, entry)),
  );
}
