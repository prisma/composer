#!/usr/bin/env node

/**
 * Moves the npm `latest` dist-tag to a published release on every package
 * the publish workflow publishes. Run by `.github/workflows/promote.yml`.
 *
 * Usage: node scripts/promote-packages.ts --version <x.y.z> [--dry-run]
 *
 * It first checks every package has the version on npm, and changes nothing
 * unless all do. Packages already on the version are left alone, so a second
 * run is harmless. A real run reads the npm token from `NPM_TOKEN`; npm gets
 * it through an npmrc that names the variable, never the value.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertReleaseVersion,
  type PackageOnNpm,
  planPromotion,
} from './promote-packages-utils.ts';

const args = process.argv.slice(2);
let version: string | undefined;
let dryRun = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--version') version = args[++i];
  else if (args[i] === '--dry-run') dryRun = true;
  else {
    console.error(`Unknown argument: ${args[i]}`);
    process.exit(2);
  }
}
if (version === undefined) {
  console.error('Usage: promote-packages.ts --version <x.y.z> [--dry-run]');
  process.exit(2);
}
assertReleaseVersion(version);

interface WorkspacePackage {
  name?: string;
  path?: string;
  private?: boolean;
}

function publishedPackageNames(): string[] {
  const listJson = execFileSync('pnpm', ['list', '-r', '--json', '--depth', '-1'], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const workspace: WorkspacePackage[] = JSON.parse(listJson);
  return workspace.flatMap((p) => (!p.private && p.path && p.name ? [p.name] : []));
}

function npmView(spec: string, field: string): string {
  return execFileSync('npm', ['view', spec, field], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function hasVersionOnNpm(name: string, release: string): boolean {
  try {
    return npmView(`${name}@${release}`, 'version') === release;
  } catch (error) {
    if (error instanceof Error && 'stderr' in error && String(error.stderr).includes('E404')) {
      return false;
    }
    throw error;
  }
}

const names = publishedPackageNames();
const packages: PackageOnNpm[] = names.map((name) => ({
  name,
  hasVersion: hasVersionOnNpm(name, version),
  latest: npmView(name, 'dist-tags.latest') || undefined,
}));
const plan = planPromotion(version, packages);

console.log(`Promoting ${version} to latest${dryRun ? ' (dry run)' : ''}.`);
for (const pkg of packages) console.log(`  ${pkg.name}: latest is ${pkg.latest ?? '(none)'}`);

if (plan.missing.length > 0) {
  console.error(
    `Not promoting: ${version} is not on npm for ${plan.missing.join(', ')}. Nothing was changed.`,
  );
  process.exit(1);
}
for (const name of plan.alreadyLatest) console.log(`  ${name}: already on ${version}`);
for (const name of plan.toMove)
  console.log(`  ${name}: ${dryRun ? 'would move' : 'will move'} latest to ${version}`);

if (dryRun || plan.toMove.length === 0) process.exit(0);

if (!process.env['NPM_TOKEN']) {
  console.error(
    'NPM_TOKEN is not set. Add it as a secret of the npm-promote environment for this run (docs/oss/versioning.md). Nothing was changed.',
  );
  process.exit(1);
}

const configDir = mkdtempSync(join(process.env['RUNNER_TEMP'] ?? tmpdir(), 'promote-'));
const npmrc = join(configDir, '.npmrc');
// biome-ignore lint/suspicious/noTemplateCurlyInString: npm expands ${NPM_TOKEN} itself, so the file never holds the token.
writeFileSync(npmrc, '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n');
try {
  for (const name of plan.toMove) {
    execFileSync(
      'npm',
      ['dist-tag', 'add', `${name}@${version}`, 'latest', '--userconfig', npmrc],
      {
        stdio: 'inherit',
      },
    );
  }
} finally {
  rmSync(configDir, { recursive: true, force: true });
}

// The registry can serve the old tag for a little while after a change.
let stillBehind = names;
for (let attempt = 1; attempt <= 6; attempt++) {
  stillBehind = stillBehind.filter((name) => npmView(name, 'dist-tags.latest') !== version);
  if (stillBehind.length === 0) break;
  if (attempt < 6) execFileSync('sleep', ['10']);
}
if (stillBehind.length > 0) {
  console.error(`latest is not on ${version} for ${stillBehind.join(', ')} after promotion.`);
  process.exit(1);
}
console.log(`latest is on ${version} for every package.`);
