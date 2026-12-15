#!/usr/bin/env node

/**
 * Fails a release pull request (one that changes the root `version`) that has
 * no written notes at `docs/releases/v<version>.md` (ADR-0072). Compares
 * against the pull request's base branch; outside a pull request it checks
 * nothing. It fetches only the base's tip in a clone that is already shallow,
 * such as CI's, and never makes a full clone shallow.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'pathe';
import { releaseNotesPath, releaseNotesProblems, versionOf } from './release-notes-utils.ts';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const baseRef = process.env['GITHUB_BASE_REF'] || process.argv[2];

if (!baseRef) {
  console.log('Not a pull request and no base branch given: nothing to check.');
  process.exit(0);
}

const isShallow =
  execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
    cwd: rootDir,
    encoding: 'utf-8',
  }).trim() === 'true';
const depth = isShallow ? ['--depth=1'] : [];
execFileSync('git', ['fetch', '--quiet', ...depth, 'origin', baseRef], {
  cwd: rootDir,
  stdio: 'inherit',
});
const baseVersion = versionOf(
  execFileSync('git', ['show', 'FETCH_HEAD:package.json'], { cwd: rootDir, encoding: 'utf-8' }),
);
const headVersion = versionOf(readFileSync(join(rootDir, 'package.json'), 'utf-8'));
const notesFile = join(rootDir, releaseNotesPath(headVersion));
const notes = existsSync(notesFile) ? readFileSync(notesFile, 'utf-8') : undefined;

const problems = releaseNotesProblems({ baseVersion, headVersion, notes });
for (const problem of problems) console.error(problem);
process.exit(problems.length === 0 ? 0 : 1);
