#!/usr/bin/env node

/**
 * Moves the npm `latest` dist-tag to a published release on every package
 * the publish workflow publishes. Run by `.github/workflows/promote.yml`.
 *
 * Usage: node scripts/promote-packages.ts --version <x.y.z> [--dry-run]
 *
 * Before changing anything it checks that every package has the version on
 * npm and that every Prisma ORM version the release pins is already the
 * ORM's `latest`. Packages already on the version are left alone, so a
 * second run is harmless. A real run reads the npm token from `NPM_PROMOTE_TOKEN`;
 * npm gets it through an npmrc that names the variable, never the value.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertReleaseVersion,
  collectOrmPins,
  isOlderRelease,
  ormPinsNotLatest,
  type PackageOnNpm,
  type PublishedManifest,
  planPromotion,
} from './promote-packages-utils.ts';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
let requested: string | undefined;
let dryRun = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--version') requested = args[++i];
  else if (args[i] === '--dry-run') dryRun = true;
  else fail(`Unknown argument: ${args[i]}`);
}
if (requested === undefined) fail('Usage: promote-packages.ts --version <x.y.z> [--dry-run]');
const version: string = requested;
try {
  assertReleaseVersion(version);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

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

/** `npm view`, with `undefined` when npm has no such package or version. */
function npmView(spec: string, ...fields: string[]): string | undefined {
  try {
    const out = execFileSync('npm', ['view', spec, ...fields], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out === '' ? undefined : out;
  } catch (error) {
    if (error instanceof Error && 'stderr' in error && String(error.stderr).includes('E404')) {
      return undefined;
    }
    throw error;
  }
}

const latestOf = (name: string) => npmView(name, 'dist-tags.latest');

const names = publishedPackageNames();
const packages: PackageOnNpm[] = names.map((name) => ({
  name,
  hasVersion: npmView(`${name}@${version}`, 'version') === version,
  latest: latestOf(name),
}));
const plan = planPromotion(version, packages);

console.log(`Promoting ${version} to latest${dryRun ? ' (dry run)' : ''}.`);
for (const pkg of packages) console.log(`  ${pkg.name}: latest is ${pkg.latest ?? '(none)'}`);

if (plan.missing.length > 0) {
  fail(
    `Not promoting: ${version} is not on npm for ${plan.missing.join(', ')}. Nothing was changed.`,
  );
}

// One field per call: with several fields, npm drops the field names when
// only one of them is set.
const dependencyField = (name: string, field: string): Record<string, string> =>
  JSON.parse(npmView(`${name}@${version}`, field, '--json') ?? '{}');
const manifests: PublishedManifest[] = names.map((name) => ({
  dependencies: dependencyField(name, 'dependencies'),
  peerDependencies: dependencyField(name, 'peerDependencies'),
}));
const ormPins = collectOrmPins(manifests);
const ormLatest = new Map(ormPins.map((pin) => [pin.name, latestOf(pin.name)]));
const ormLatestOf = (name: string) => ormLatest.get(name);
for (const pin of ormPins) {
  console.log(
    `  ORM pin ${pin.name}@${pin.version}: latest is ${ormLatestOf(pin.name) ?? '(none)'}`,
  );
}
const ormMismatched = ormPinsNotLatest(ormPins, ormLatestOf);
if (ormMismatched.length > 0) {
  const listed = ormMismatched
    .map((pin) => `${pin.name}@${pin.version} (latest is ${ormLatestOf(pin.name) ?? 'unset'})`)
    .join(', ');
  fail(
    `Not promoting: ${version} pins Prisma ORM versions that are not the ORM's latest: ${listed}. ` +
      "If the ORM's latest is older, promote the ORM first. If it is newer, users would get this release with an ORM it was not released with: release Composer on that ORM, or move the ORM's latest back first. Nothing was changed.",
  );
}

for (const name of plan.alreadyLatest) console.log(`  ${name}: already on ${version}`);
for (const pkg of packages.filter((p) => plan.toMove.includes(p.name))) {
  const older = pkg.latest !== undefined && isOlderRelease(version, pkg.latest);
  console.log(
    `  ${pkg.name}: ${dryRun ? 'would move' : 'will move'} latest to ${version}${older ? `, which is OLDER than ${pkg.latest}` : ''}`,
  );
}

if (dryRun || plan.toMove.length === 0) process.exit(0);

if (!process.env['NPM_PROMOTE_TOKEN']) {
  fail(
    'NPM_PROMOTE_TOKEN is not set. Add it as a secret of the npm-promote environment for this run (docs/oss/versioning.md). Nothing was changed.',
  );
}

const configDir = mkdtempSync(join(process.env['RUNNER_TEMP'] ?? tmpdir(), 'promote-'));
const npmrc = join(configDir, '.npmrc');
// biome-ignore lint/suspicious/noTemplateCurlyInString: npm expands ${NPM_PROMOTE_TOKEN} itself, so the file never holds the token.
writeFileSync(npmrc, '//registry.npmjs.org/:_authToken=${NPM_PROMOTE_TOKEN}\n');
const moved: string[] = [];
let failedOn: string | undefined;
try {
  for (const name of plan.toMove) {
    try {
      execFileSync(
        'npm',
        ['dist-tag', 'add', `${name}@${version}`, 'latest', '--userconfig', npmrc],
        { stdio: 'inherit' },
      );
    } catch {
      failedOn = name;
      break;
    }
    moved.push(name);
  }
} finally {
  rmSync(configDir, { recursive: true, force: true });
}
if (failedOn !== undefined) {
  fail(
    `Moving latest failed for ${failedOn}. Moved so far: ${moved.join(', ') || 'none'}. Fix the cause and re-run the workflow; it skips packages already on ${version}.`,
  );
}

// The registry can serve the old tag for a little while after a change.
let stillBehind = names;
for (let attempt = 1; attempt <= 6; attempt++) {
  stillBehind = stillBehind.filter((name) => latestOf(name) !== version);
  if (stillBehind.length === 0) break;
  if (attempt < 6) execFileSync('sleep', ['10']);
}
if (stillBehind.length > 0) {
  fail(
    `latest is not on ${version} for ${stillBehind.join(', ')} after promotion. Check npm, and re-run the workflow if it has not moved.`,
  );
}
console.log(`latest is on ${version} for every package.`);
