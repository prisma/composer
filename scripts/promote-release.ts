#!/usr/bin/env node

/**
 * Checks a published release before the promotion jobs of
 * `.github/workflows/publish.yml` move `latest` to it, and writes what to
 * move. It moves no tag and needs no token (docs/oss/versioning.md).
 *
 * Usage: node scripts/promote-release.ts <version> [--release-root <dir>]
 *                                        [--allow-downgrade] [--plan-out <file>]
 *
 * `--release-root` is a checkout of the release's tag, `v<version>`, read as
 * data only: its root `package.json` and the manifests in
 * `packages/9-public/`, the only place publishable packages live. It
 * defaults to this repository. Stops when any package is not on npm at the
 * version, when a Prisma ORM version the release pins is not the ORM's
 * `latest`, and when a move would take `latest` back to an older release
 * unless `--allow-downgrade` is given.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertReleaseVersion,
  collectOrmPins,
  ormPinsNotLatest,
  type PackageOnNpm,
  type PublishedManifest,
  planPromotion,
  promotionPlan,
} from './promote-release-utils.ts';

const USAGE =
  'Usage: node scripts/promote-release.ts <version> [--release-root <dir>] [--allow-downgrade] [--plan-out <file>]';

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

let version: string | undefined;
let releaseRoot = dirname(dirname(fileURLToPath(import.meta.url)));
let allowDowngrade = false;
let planOut: string | undefined;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i] ?? '';
  const value = args[i + 1];
  if (arg === '--allow-downgrade') allowDowngrade = true;
  else if (arg === '--release-root' && value !== undefined) {
    releaseRoot = resolve(value);
    i++;
  } else if (arg === '--plan-out' && value !== undefined) {
    planOut = resolve(value);
    i++;
  } else if (!arg.startsWith('--') && version === undefined) version = arg;
  else fail(USAGE, 2);
}
if (version === undefined) fail(USAGE, 2);
const release: string = version;
try {
  assertReleaseVersion(release);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

interface Manifest {
  name?: string;
  version?: string;
  private?: boolean;
}

const readJson = (file: string): Manifest => JSON.parse(readFileSync(file, 'utf-8'));

const rootVersion = readJson(join(releaseRoot, 'package.json')).version;
if (rootVersion !== release) {
  fail(
    `The release data is release ${rootVersion}, not ${release}. Check out the release's tag, v${release}, as the release data, and run again.`,
  );
}

const publicDir = join(releaseRoot, 'packages', '9-public');
const names = readdirSync(publicDir)
  .map((dir) => join(publicDir, dir, 'package.json'))
  .filter((file) => existsSync(file))
  .map(readJson)
  .flatMap((manifest) => (!manifest.private && manifest.name ? [manifest.name] : []))
  .sort();
if (names.length === 0) fail(`No published package found in ${publicDir}.`);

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

const packages: PackageOnNpm[] = names.map((name) => ({
  name,
  hasVersion: npmView(`${name}@${release}`, 'version') === release,
  latest: latestOf(name),
}));
const promotion = planPromotion(release, packages);

console.log(`Promoting release ${release} to latest:`);
for (const pkg of packages) console.log(`  ${pkg.name}: latest is ${pkg.latest ?? '(none)'}`);

if (promotion.missing.length > 0) {
  fail(`Not promoting: ${release} is not on npm for ${promotion.missing.join(', ')}.`);
}

// One field per call: with several fields, npm drops the field names when
// only one of them is set.
const dependencyField = (name: string, field: string): Record<string, string> =>
  JSON.parse(npmView(`${name}@${release}`, field, '--json') ?? '{}');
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
    `Not promoting: ${release} pins Prisma ORM versions that are not the ORM's latest: ${listed}. ` +
      "If the ORM's latest is older, promote the ORM first. If it is newer, users would get this release with an ORM it was not released with: release Composer on that ORM, or move the ORM's latest back first.",
  );
}

const backwards = promotion.moves.filter((move) => move.back);
if (backwards.length > 0 && !allowDowngrade) {
  fail(
    `Not promoting: this moves latest back to an older release for ${backwards
      .map((move) => `${move.name} (latest is ${move.from})`)
      .join(', ')}. Run again with allow-downgrade to roll back on purpose.`,
  );
}

for (const name of promotion.unchanged) console.log(`  ${name}: already on ${release}`);
for (const move of promotion.moves) {
  console.log(
    `  ${move.name}: moves latest to ${release}${move.back ? ' (back to an older release)' : ''}`,
  );
}

if (planOut !== undefined) {
  writeFileSync(planOut, `${JSON.stringify(promotionPlan(release, names))}\n`);
}
