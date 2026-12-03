/**
 * The host half of scripts/check-cli-engine-pin.mjs: the installed `prisma`
 * host must run the workspace's command family and load the workspace's
 * `@prisma/composer` and `@prisma/composer-prisma-cloud`, and the host and the
 * family must load one copy of `@prisma/cli-engine`.
 *
 * It compares resolved copies, not declared versions. The release order is
 * engine, then Composer, then the host, so between releases the published
 * host declares an older engine than the workspace pins. That is expected;
 * two engine copies loaded in one process is not.
 */

import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';

const ENGINE = '@prisma/cli-engine';
const FAMILY = '@prisma/composer-cli/family';
const overrideHint = (name) =>
  `Check the root package.json's pnpm override of ${name} and its ${name} devDependency (gotchas.md).`;

function firstLine(error) {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

/** Where a module the given file would import actually lives on disk. */
function realResolve(fromFile, specifier) {
  return realpathSync(createRequire(fromFile).resolve(specifier));
}

function isInside(file, dir) {
  return file.startsWith(realpathSync(dir) + sep);
}

/**
 * Every failure for the host at `hostManifestPath` against the workspace
 * family package at `cliDir` and the workspace libraries in `libraryDirs`
 * (package name to directory); an empty list when all hold.
 */
export function checkHost({ hostManifestPath, cliDir, libraryDirs }) {
  const failures = [];
  for (const [name, dir] of Object.entries(libraryDirs)) {
    let resolved;
    try {
      resolved = realResolve(hostManifestPath, `${name}/package.json`);
    } catch (error) {
      failures.push(
        `the installed prisma cannot resolve ${name} (${firstLine(error)}). ${overrideHint(name)}`,
      );
      continue;
    }
    if (!isInside(resolved, dir)) {
      failures.push(
        `the installed prisma resolves ${name} to ${resolved}, not to the workspace package. ${overrideHint(name)}`,
      );
    }
  }

  const familyEntry = join(cliDir, 'dist/family.mjs');
  if (!existsSync(familyEntry)) {
    return [
      ...failures,
      `${familyEntry} does not exist: build @prisma/composer-cli first (pnpm turbo run build --filter=@prisma/composer-cli).`,
    ];
  }

  let family;
  try {
    family = realResolve(hostManifestPath, FAMILY);
  } catch (error) {
    return [
      ...failures,
      `the installed prisma cannot resolve ${FAMILY} (${firstLine(error)}). ${overrideHint('@prisma/composer-cli')}`,
    ];
  }
  if (!isInside(family, cliDir)) {
    return [
      ...failures,
      `the installed prisma resolves @prisma/composer-cli to ${family}, not to the workspace package. ${overrideHint('@prisma/composer-cli')}`,
    ];
  }

  const hostEngine = realResolve(hostManifestPath, `${ENGINE}/package.json`);
  const familyEngine = realResolve(family, `${ENGINE}/package.json`);
  if (hostEngine !== familyEngine) {
    failures.push(
      `the host and the family load different copies of ${ENGINE}: ${hostEngine} and ${familyEngine}. ` +
        `The host declares a different engine than the workspace pins; during a tandem release, add a root pnpm override of ${ENGINE} to the workspace pin.`,
    );
  }
  return failures;
}
