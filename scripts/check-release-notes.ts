#!/usr/bin/env node

/**
 * Fails a release pull request (one that changes the root `version`) that has
 * no written notes at `docs/releases/v<version>.md` (ADR-0072). Compares
 * against the pull request's base branch; outside a pull request it checks
 * nothing. It fetches only the base's tip in a clone that is already shallow,
 * such as CI's, and never makes a full clone shallow.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'pathe';
import { basePackageJson } from './pull-request-base.ts';
import { releaseNotesPath, releaseNotesProblems, versionOf } from './release-notes-utils.ts';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const baseRef = process.env['GITHUB_BASE_REF'] || process.argv[2];

if (!baseRef) {
  console.log('Not a pull request and no base branch given: nothing to check.');
  process.exit(0);
}

const baseVersion = versionOf(basePackageJson(rootDir, baseRef));
const headVersion = versionOf(readFileSync(join(rootDir, 'package.json'), 'utf-8'));
const notesFile = join(rootDir, releaseNotesPath(headVersion));
const notes = existsSync(notesFile) ? readFileSync(notesFile, 'utf-8') : undefined;

const problems = releaseNotesProblems({ baseVersion, headVersion, notes });
for (const problem of problems) console.error(problem);
process.exit(problems.length === 0 ? 0 : 1);
