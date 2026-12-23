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
 * defaults to this repository. Stops when any package, or a Prisma ORM version
 * the release pins, is not on npm, when the ORM's `latest` is newer than a
 * pinned version, and when a move would take `latest` back to an older release
 * unless `--allow-downgrade` is given. A pinned version that is not the ORM's
 * `latest` yet stops only a rollback: otherwise the promote job waits for it.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertReleaseVersion,
  checkOrmPins,
  collectOrmPins,
  isRollback,
  type OrmPinOnNpm,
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
  .sort(); // The move order: prisma's promotion relies on it (docs/oss/versioning.md).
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

/** The current `latest`, read from an address the registry does not cache, unlike `npm view`'s. */
function latestOf(name: string): string | undefined {
  const url = `https://registry.npmjs.org/-/package/${name.replace('/', '%2f')}/dist-tags`;
  const answer = execFileSync(
    'curl',
    ['-sS', '--max-time', '30', '--retry', '3', '-w', '\n%{http_code}', url],
    { encoding: 'utf-8' },
  ).trim();
  const [body, status] = [answer.slice(0, answer.lastIndexOf('\n')), answer.slice(-3)];
  if (status === '404') return undefined;
  if (status !== '200') throw new Error(`Reading the latest of ${name} failed: HTTP ${status}.`);
  return JSON.parse(body).latest;
}

const onNpm = (name: string, version: string) => ({
  hasVersion: npmView(`${name}@${version}`, 'version') === version,
  latest: latestOf(name),
});

const packages: PackageOnNpm[] = names.map((name) => ({ name, ...onNpm(name, release) }));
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
const ormPins: OrmPinOnNpm[] = collectOrmPins(manifests).map((pin) => ({
  ...pin,
  ...onNpm(pin.name, pin.version),
}));
for (const pin of ormPins) {
  console.log(`  ORM pin ${pin.name}@${pin.version}: latest is ${pin.latest ?? '(none)'}`);
}
const ormCheck = checkOrmPins(ormPins);
const listPins = (pins: readonly OrmPinOnNpm[]) =>
  pins.map((pin) => `${pin.name}@${pin.version} (latest is ${pin.latest ?? 'not set'})`).join(', ');
if (ormCheck.missing.length > 0) {
  fail(
    `Not promoting: ${release} pins Prisma ORM versions that are not on npm: ${listPins(ormCheck.missing)}.`,
  );
}
if (ormCheck.superseded.length > 0) {
  fail(
    `Not promoting: the ORM's latest is newer than the versions ${release} pins: ${listPins(ormCheck.superseded)}. ` +
      "Users would get this release with an ORM it was not released with. Release Composer on that ORM, or move the ORM's latest back first.",
  );
}

if (ormCheck.waiting.length > 0 && isRollback(promotion, allowDowngrade)) {
  fail(
    `Not promoting: this rolls back to a release that pins Prisma ORM versions newer than the ORM's latest: ${listPins(ormCheck.waiting)}. ` +
      "Move the ORM's latest to those versions first.",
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

if (ormCheck.waiting.length > 0) {
  console.log(
    `::notice::If promoted now, latest would not move until these pinned ORM versions are latest: ${listPins(ormCheck.waiting)}.`,
  );
}

if (planOut !== undefined) {
  writeFileSync(planOut, `${JSON.stringify(promotionPlan(release, names, ormPins))}\n`);
}
