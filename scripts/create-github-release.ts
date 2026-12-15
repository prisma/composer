#!/usr/bin/env node

/**
 * Creates the GitHub Release `v<VERSION>` at `GITHUB_SHA`, or retargets it on
 * a rerun. The release's notes from `docs/releases/v<VERSION>.md` come first
 * (ADR-0072), then GitHub's generated list of merged pull requests.
 * `--latest=false`: promote.yml gives the release GitHub's "Latest" mark when
 * it moves npm `latest`.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'pathe';
import { releaseNotesPath } from './release-notes-utils.ts';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const version = process.env['VERSION'];
const sha = process.env['GITHUB_SHA'];
if (!version || !sha) throw new Error('VERSION and GITHUB_SHA must be set');

const tag = `v${version}`;
const gh = (args: string[]) => execFileSync('gh', args, { cwd: rootDir, stdio: 'inherit' });

let exists = true;
try {
  execFileSync('gh', ['release', 'view', tag], { cwd: rootDir, stdio: 'ignore' });
} catch {
  exists = false;
}

if (exists) {
  gh(['release', 'edit', tag, '--target', sha, '--title', tag]);
} else {
  const notesFile = join(rootDir, releaseNotesPath(version));
  const notes = existsSync(notesFile) ? ['--notes', readFileSync(notesFile, 'utf-8')] : [];
  if (notes.length === 0)
    console.warn(`No ${releaseNotesPath(version)}: the release gets generated notes only.`);
  gh([
    'release',
    'create',
    tag,
    '--target',
    sha,
    '--title',
    tag,
    '--latest=false',
    ...notes,
    '--generate-notes',
  ]);
}
