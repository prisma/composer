/**
 * The host half of scripts/check-cli-engine-pin.mjs. The list of packages to
 * check comes from the installed `prisma` host's own `dependencies`:
 *
 * - Every dependency that is a workspace package must resolve, from the host,
 *   to that workspace package. A host release that adds one fails here until
 *   the root has its pnpm override and devDependency.
 * - Every other `@prisma/*` dependency that a workspace package also declares
 *   (the engine, the ORM packages, the Management API SDK) must be the same
 *   copy from the host as from each workspace package that declares it.
 *
 * It compares resolved copies, not declared versions. The release order is
 * engine, ORM, Composer, then the host, so between releases the published
 * host may declare older versions than the workspace pins. That is expected;
 * two copies loaded in one process is not.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';

const CLI = '@prisma/composer-cli';
const FAMILY = `${CLI}/family`;

function firstLine(error) {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

function overrideHint(name) {
  return `Check the root package.json's pnpm override of ${name} and its ${name} devDependency (gotchas.md).`;
}

function readManifest(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
}

/**
 * The real folder of the package `name` as Node finds it from `fromDir`: the
 * first `node_modules/<name>` walking up. It does not go through the
 * package's `exports`, which need not list `./package.json`.
 */
function packageDir(fromDir, name) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) return undefined;
  }
}

function isInside(file, dir) {
  return file === dir || file.startsWith(dir + sep);
}

function declares(manifest, name) {
  return [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies].some(
    (deps) => deps?.[name] !== undefined,
  );
}

function checkFamily(hostDir, cliDir) {
  const familyEntry = join(cliDir, 'dist/family.mjs');
  if (!existsSync(familyEntry)) {
    return [
      `${familyEntry} does not exist: build ${CLI} first (pnpm turbo run build --filter=${CLI}).`,
    ];
  }
  let family;
  try {
    family = realpathSync(createRequire(join(hostDir, 'package.json')).resolve(FAMILY));
  } catch (error) {
    return [
      `the installed prisma cannot resolve ${FAMILY} (${firstLine(error)}). ${overrideHint(CLI)}`,
    ];
  }
  if (!isInside(family, cliDir)) {
    return [
      `the installed prisma resolves ${FAMILY} to ${family}, not to the workspace package. ${overrideHint(CLI)}`,
    ];
  }
  return [];
}

/**
 * Every failure for the host at `hostManifestPath` against the workspace
 * packages in `workspacePackages` (each `{ name, dir }`); an empty list when
 * all hold.
 */
export function checkHost({ hostManifestPath, workspacePackages }) {
  const hostDir = realpathSync(dirname(hostManifestPath));
  const hostDependencies = Object.keys(readManifest(hostDir).dependencies ?? {});
  const workspace = workspacePackages.map(({ name, dir }) => {
    const realDir = realpathSync(dir);
    return { name, dir: realDir, manifest: readManifest(realDir) };
  });
  const workspaceDirs = new Map(workspace.map(({ name, dir }) => [name, dir]));
  const failures = [];

  for (const name of hostDependencies) {
    const workspaceDir = workspaceDirs.get(name);
    const hostCopy = packageDir(hostDir, name);

    if (workspaceDir !== undefined) {
      if (hostCopy === undefined) {
        failures.push(`the installed prisma cannot find ${name}. ${overrideHint(name)}`);
      } else if (hostCopy !== workspaceDir) {
        failures.push(
          `the installed prisma resolves ${name} to ${hostCopy}, not to the workspace package. ${overrideHint(name)}`,
        );
      } else if (name === CLI) {
        failures.push(...checkFamily(hostDir, workspaceDir));
      }
      continue;
    }

    if (!name.startsWith('@prisma/')) continue;
    const declarers = workspace.filter(({ manifest }) => declares(manifest, name));
    if (declarers.length === 0) continue;
    if (hostCopy === undefined) {
      failures.push(`the installed prisma cannot find ${name}; run pnpm install.`);
      continue;
    }
    const mismatched = declarers
      .map(({ name: declarer, dir }) => ({ declarer, copy: packageDir(dir, name) }))
      .filter(({ copy }) => copy !== undefined && copy !== hostCopy);
    if (mismatched.length > 0) {
      const copies = mismatched.map(({ declarer, copy }) => `${declarer} at ${copy}`);
      failures.push(
        `the host loads ${name} from ${hostCopy}, but workspace packages load different copies: ${copies.join(', ')}. ` +
          `The host was built on a different ${name} than the workspace pins; until a host release matches it, add a root pnpm override of ${name} to the workspace pin.`,
      );
    }
  }
  return failures;
}
