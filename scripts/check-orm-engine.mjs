// A Composer release must run on the engine its pinned Prisma ORM requires, and must not rely on the root
// override that forces one engine on everything, because an override is not published. A release must also
// pin an ORM release: a `prisma` release cannot depend on a dev build, so it could never carry that Composer.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { overriddenPackage } from './pnpm-override-key.mjs';
import { basePackageJson } from './pull-request-base.ts';

const ENGINE = '@prisma/cli-engine';
const ORM_PACKAGE = /^orm-/;

/**
 * @param {{
 *   engine: string,
 *   ormPackages: readonly { name: string, version: string, path: string, engine: string | undefined }[],
 *   overrides: Readonly<Record<string, string>>,
 * }} input
 * @returns {string[]}
 */
export function ormEngineViolations({ engine, ormPackages, overrides }) {
  const fix =
    'Move the ORM pin to the ORM release that requires this engine, and remove the override.';
  const violations = ormPackages
    .filter(
      (pkg) =>
        pkg.engine !== undefined &&
        !semver.satisfies(engine, pkg.engine, { includePrerelease: true }),
    )
    .map(
      (pkg) =>
        `${pkg.name}@${pkg.version} (${pkg.path}) requires ${ENGINE} ${pkg.engine}, but Composer pins ${engine}. ${fix}`,
    );
  for (const [key, value] of Object.entries(overrides)) {
    if (overriddenPackage(key) === ENGINE) {
      violations.push(
        `The root package.json overrides ${ENGINE} with "${value}" (pnpm.overrides["${key}"]). A release must not depend on it, because an override is not published. ${fix}`,
      );
    }
  }
  return violations;
}

/**
 * The installed ORM packages that are dev builds, which a Composer release must not pin.
 * @param {readonly { name: string, version: string, path: string }[]} ormPackages
 * @returns {string[]}
 */
export function ormDevBuildViolations(ormPackages) {
  return ormPackages
    .filter((pkg) => semver.prerelease(pkg.version)?.includes('dev'))
    .map(
      (pkg) =>
        `${pkg.name}@${pkg.version} (${pkg.path}) is a dev build of the ORM. No prisma release can depend on one, so it could not carry this Composer release. Move the ORM pins to the ORM release on this engine.`,
    );
}

/** Every installed `@prisma/orm-*` copy under `nodeModules`, nested ones included. Symlinks, such as workspace packages, are not followed. */
export function installedOrmPackages(nodeModules) {
  if (!existsSync(nodeModules)) return [];
  return readdirSync(nodeModules).flatMap((entry) => {
    const dir = join(nodeModules, entry);
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) return [];
    if (!entry.startsWith('@')) return installedOrmPackages(join(dir, 'node_modules'));
    return readdirSync(dir).flatMap((name) => {
      const pkgDir = join(dir, name);
      if (lstatSync(pkgDir).isSymbolicLink() || !lstatSync(pkgDir).isDirectory()) return [];
      const nested = installedOrmPackages(join(pkgDir, 'node_modules'));
      const manifest = join(pkgDir, 'package.json');
      if (entry !== '@prisma' || !ORM_PACKAGE.test(name) || !existsSync(manifest)) return nested;
      const pkg = JSON.parse(readFileSync(manifest, 'utf-8'));
      return [
        {
          name: pkg.name,
          version: pkg.version,
          path: pkgDir,
          engine: pkg.dependencies?.[ENGINE] ?? pkg.peerDependencies?.[ENGINE],
        },
        ...nested,
      ];
    });
  });
}

function isDirectRun() {
  return (
    process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split('/').pop())
  );
}

if (isDirectRun()) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const manifest = (path) => JSON.parse(readFileSync(join(rootDir, path), 'utf-8'));
  const root = manifest('package.json');

  // With --release-pr, only a pull request that changes the root version is checked: the publish
  // workflow checks every release, and this stops one that cannot publish from merging.
  const release = process.argv.includes('--release') || process.argv.includes('--release-pr');
  if (process.argv.includes('--release-pr')) {
    const baseRef = process.env['GITHUB_BASE_REF'];
    const baseVersion = baseRef ? JSON.parse(basePackageJson(rootDir, baseRef)).version : undefined;
    if (baseVersion === undefined || baseVersion === root.version) {
      console.log('check-orm-engine: not a release pull request, nothing to check.');
      process.exit(0);
    }
  }

  const engine = manifest('packages/9-public/composer-cli/package.json').peerDependencies?.[ENGINE];
  const ormPackages = packageDirs(rootDir).flatMap((dir) =>
    installedOrmPackages(join(dir, 'node_modules')),
  );
  const relativeOrmPackages = ormPackages.map((pkg) => ({
    ...pkg,
    path: relative(rootDir, pkg.path),
  }));
  const violations = [
    ...ormEngineViolations({
      engine,
      ormPackages: relativeOrmPackages,
      overrides: root.pnpm?.overrides ?? {},
    }),
    ...(release ? ormDevBuildViolations(relativeOrmPackages) : []),
  ];
  if (violations.length > 0) {
    console.error(`check-orm-engine: Composer cannot be released on ${ENGINE} ${engine}:`);
    for (const line of violations) console.error(`  - ${line}`);
    process.exit(1);
  }
  console.log(
    `check-orm-engine: ${ormPackages.length} installed @prisma/orm-* package(s) allow ${ENGINE} ${engine}, and nothing overrides it.`,
  );
}

/** The repository root and every package directory in it, each of which can hold its own node_modules. */
function packageDirs(rootDir) {
  return execFileSync('git', ['ls-files', '*package.json'], { cwd: rootDir, encoding: 'utf-8' })
    .split('\n')
    .filter(Boolean)
    .map((file) => join(rootDir, dirname(file)));
}
