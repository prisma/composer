// A Composer release must run on the engine its pinned Prisma ORM requires, and must not rely on the root
// override that forces one engine on everything, because an override is not published. Runs at publish only.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { overriddenPackage } from './pnpm-override-key.mjs';

const ENGINE = '@prisma/cli-engine';
const ORM_PACKAGE = /^@prisma\/orm-/;

/**
 * @param {{
 *   engine: string,
 *   ormPackages: readonly { name: string, version: string, engine: string | undefined }[],
 *   overrides: Readonly<Record<string, string>>,
 * }} input
 * @returns {string[]}
 */
export function ormEngineViolations({ engine, ormPackages, overrides }) {
  const fix =
    'Move the ORM pin to the ORM release that requires this engine, and remove the override.';
  const violations = ormPackages
    .filter((pkg) => pkg.engine !== undefined && pkg.engine !== engine)
    .map(
      (pkg) =>
        `${pkg.name}@${pkg.version} requires ${ENGINE} ${pkg.engine}, but Composer pins ${engine}. ${fix}`,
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

function isDirectRun() {
  return (
    process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split('/').pop())
  );
}

if (isDirectRun()) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const manifest = (path) => JSON.parse(readFileSync(join(rootDir, path), 'utf-8'));
  const root = manifest('package.json');
  const engine = manifest('packages/9-public/composer-cli/package.json').peerDependencies?.[ENGINE];
  const scope = join(rootDir, 'node_modules', '@prisma');
  const ormPackages = readdirSync(scope)
    .map((dir) => `@prisma/${dir}`)
    .filter((name) => ORM_PACKAGE.test(name))
    .map((name) => {
      const pkg = manifest(join('node_modules', name, 'package.json'));
      return {
        name,
        version: pkg.version,
        engine: pkg.dependencies?.[ENGINE] ?? pkg.peerDependencies?.[ENGINE],
      };
    });
  const violations = ormEngineViolations({
    engine,
    ormPackages,
    overrides: root.pnpm?.overrides ?? {},
  });
  if (violations.length > 0) {
    console.error(`check-orm-engine: Composer cannot be released on ${ENGINE} ${engine}:`);
    for (const line of violations) console.error(`  - ${line}`);
    process.exit(1);
  }
  console.log(
    `check-orm-engine: ${ormPackages.length} installed @prisma/orm-* package(s) agree on ${ENGINE} ${engine}, and nothing overrides it.`,
  );
}
