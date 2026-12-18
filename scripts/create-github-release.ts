#!/usr/bin/env node

/**
 * Creates the GitHub Release `v<VERSION>` at `GITHUB_SHA`, or retargets it on
 * a rerun. The release's notes from `docs/releases/v<VERSION>.md` come first
 * (ADR-0072), then GitHub's generated list of merged pull requests.
 * `--latest=false`: the mark-latest job of publish.yml gives the release
 * GitHub's "Latest" mark when it moves npm `latest`.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'pathe';
import { githubReleaseArgs, releaseNotesPath } from './release-notes-utils.ts';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const version = process.env['VERSION'];
const sha = process.env['GITHUB_SHA'];
if (!version || !sha) throw new Error('VERSION and GITHUB_SHA must be set');

let releaseExists = true;
try {
  execFileSync('gh', ['release', 'view', `v${version}`], { cwd: rootDir, stdio: 'ignore' });
} catch {
  releaseExists = false;
}

const notesFile = join(rootDir, releaseNotesPath(version));
const hasNotes = existsSync(notesFile);
if (!releaseExists && !hasNotes) {
  console.warn(`No ${releaseNotesPath(version)}: the release gets generated notes only.`);
}

execFileSync(
  'gh',
  githubReleaseArgs({ version, sha, releaseExists, notesFile: hasNotes ? notesFile : undefined }),
  {
    cwd: rootDir,
    stdio: 'inherit',
  },
);
