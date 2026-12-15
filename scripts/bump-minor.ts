#!/usr/bin/env node

/**
 * Maintainer-facing minor-bump.
 *
 * Reads the root `package.json` version *as committed at HEAD*, computes
 * the next minor (`0.7.0` → `0.8.0`), writes that value to every
 * workspace `package.json` via `set-version.ts`, and regenerates
 * `pnpm-lock.yaml` so the lockfile's `workspace:<version>` specifiers
 * match the new manifests (CI installs with `--frozen-lockfile` and
 * fails on any mismatch), then re-emits every contract, because an emitted
 * contract records the auth pack's version, and writes the release notes
 * file with a placeholder for the maintainer to fill in (ADR-0072).
 *
 * Reading from HEAD (rather than disk) is what makes the script
 * idempotent: re-running it without committing the previous bump
 * would otherwise read the *bumped* root version and double-advance
 * the minor.
 *
 * Designed to be invoked from a maintainer skill (see
 * `docs/oss/versioning.md` for the procedure). The skill is
 * responsible for: branch creation, commit, and PR opening.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'pathe';
import { assertCanonicalBase, computeNextMinor } from './determine-version-utils.ts';
import { releaseNotesPath, releaseNotesTemplate } from './release-notes-utils.ts';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

function readRootVersionAtHead(): string {
  const json = execFileSync('git', ['show', 'HEAD:package.json'], {
    cwd: rootDir,
    encoding: 'utf-8',
  });

  const parsed: { version?: unknown } = JSON.parse(json);
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error(
      'Root package.json at HEAD is missing a `version` field. ' +
        'The bump-minor script requires a canonical base to start from.',
    );
  }
  return parsed.version;
}

const currentVersion = readRootVersionAtHead();
assertCanonicalBase(currentVersion);

const nextVersion = computeNextMinor(currentVersion);

console.log(`Current root version (HEAD): ${currentVersion}`);
console.log(`Next minor version:          ${nextVersion}`);
console.log('');

const setVersionScript = join(rootDir, 'scripts', 'set-version.ts');
execFileSync('node', [setVersionScript, nextVersion], {
  cwd: rootDir,
  stdio: 'inherit',
});

console.log('');
console.log('Regenerating pnpm-lock.yaml…');
execFileSync('pnpm', ['install', '--lockfile-only'], {
  cwd: rootDir,
  stdio: 'inherit',
});

console.log('');
console.log('Re-emitting contracts, which record the auth pack version…');
execFileSync('pnpm', ['contracts:emit'], {
  cwd: rootDir,
  stdio: 'inherit',
});

const notesFile = join(rootDir, releaseNotesPath(nextVersion));
if (!existsSync(notesFile)) {
  mkdirSync(dirname(notesFile), { recursive: true });
  writeFileSync(notesFile, releaseNotesTemplate());
}
console.log('');
console.log(
  `Write the breaking changes in ${releaseNotesPath(nextVersion)}; CI refuses the placeholder.`,
);
