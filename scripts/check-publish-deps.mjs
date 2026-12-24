#!/usr/bin/env node
// Publish-time CI gate.
//
// For every publishable package, packs the tarball that `pnpm publish` would
// upload to the registry and runs two checks against the tarball's
// `package.json`:
//
//   1. `workspace:` / `catalog:` leak check. Both are pnpm-internal
//      protocols, meaningless on the registry and install-breaking for
//      downstream npm/pnpm/yarn consumers. `pnpm publish` rewrites them on
//      its own, but `npm publish` and some CI flows do not — this catches
//      the leak before the broken tarball reaches the registry. Covers
//      every dep field.
//
//   2. Internal-workspace-package exact-pin check. Every dependency in
//      `dependencies`, `peerDependencies`, and `optionalDependencies` (the
//      three fields that ship to consumers; `devDependencies` is skipped)
//      whose name belongs to the workspace's own packages must be a single
//      exact version `X.Y.Z` (with an optional semver pre-release suffix).
//      Carets, tildes, ranges, and wildcards all fail. Combined with the
//      `workspace:<X.Y.Z>` literal-version form in the source manifests,
//      this is the mechanism that gives every published internal package
//      an exact pin on its siblings.
//
//      Membership in "the workspace's own packages" is determined by
//      `pnpm list -r`, not by name prefix: the `@prisma/` npm scope is
//      shared with external packages (e.g. `@prisma/management-api-sdk`)
//      that must not be treated as internal.
//
//   3. Private-workspace-package check. A published package cannot ship a
//      dependency on a private workspace package because that dependency is
//      not available to registry consumers. Build-only dependencies belong in
//      `devDependencies`, which are not installed by consumers.
//
//   4. Version type check. The `ComposerVersion` type in the declaration files
//      of `@prisma/composer` must be the version of the package. It is what
//      makes two versions of Composer in one app fail the type check
//      (ADR-0076), and a wrong one would turn that off without a word.
//
// Usage:
//   node scripts/check-publish-deps.mjs           — exit 1 on any violation
//   node scripts/check-publish-deps.mjs --json    — same, with JSON report
//
// Wired into `.github/workflows/publish.yml` immediately before the publish
// step. Also runnable locally: `pnpm check:publish-deps`.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEP_FIELDS = /** @type {const} */ ([
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]);

// The internal-workspace-package exact-pin check looks only at the three
// fields that ship to consumers. devDependencies aren't installed by
// consumers so imprecise specs there don't affect the type-identity
// invariant the pin check enforces.
const SHIPPED_DEP_FIELDS = /** @type {const} */ ([
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
]);

const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Returns true if `spec` is a published-tarball-poisoning specifier
 * (`workspace:*`, `catalog:foo`, etc.). Both pnpm-internal protocols are
 * meaningless on the registry and break downstream installs.
 *
 * Exported so the unit test in
 * `test/scripts/check-publish-deps.test.mjs` can exercise the rule
 * without packing tarballs.
 */
export function isLeak(spec) {
  return typeof spec === 'string' && (spec.startsWith('workspace:') || spec.startsWith('catalog:'));
}

/**
 * Walks every dependency field on a package.json-shaped object and
 * returns the list of `(field, name, spec)` triples that
 * {@link isLeak} flags. Pure / side-effect-free; exported for tests.
 *
 * @param {Record<string, unknown>} pkgJson
 * @returns {Array<{ field: string; name: string; spec: string }>}
 */
export function findLeaks(pkgJson) {
  const leaks = [];
  for (const field of DEP_FIELDS) {
    const deps = pkgJson[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (isLeak(spec)) {
        leaks.push({ field, name, spec });
      }
    }
  }
  return leaks;
}

/**
 * Returns true if `spec` is a clean exact-version specifier
 * (`X.Y.Z` or `X.Y.Z-<prerelease>`). Carets, tildes, ranges, and
 * wildcards return false. Anything non-string returns false.
 *
 * Exported for unit tests.
 */
export function isExactPnVersion(spec) {
  return typeof spec === 'string' && EXACT_VERSION_RE.test(spec);
}

/**
 * Walks `dependencies`, `peerDependencies`, and `optionalDependencies`
 * on a package.json-shaped object and returns the list of
 * `(field, name, spec)` triples where a dependency on one of the
 * workspace's own packages (per `internalNames`) is not pinned to an
 * exact version. Specs already flagged by {@link isLeak} are skipped —
 * those are reported by the leak rule to avoid double-attribution
 * noise. Pure / side-effect-free.
 *
 * @param {Record<string, unknown>} pkgJson
 * @param {Set<string>} internalNames names of the workspace's own packages
 * @returns {Array<{ field: string; name: string; spec: string }>}
 */
export function findPnPinViolations(pkgJson, internalNames) {
  const violations = [];
  for (const field of SHIPPED_DEP_FIELDS) {
    const deps = pkgJson[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (!internalNames.has(name)) continue;
      if (typeof spec !== 'string') continue;
      if (isLeak(spec)) continue; // reported by the leak rule
      if (!isExactPnVersion(spec)) {
        violations.push({ field, name, spec });
      }
    }
  }
  return violations;
}

/**
 * Walks the dependency fields installed by package consumers and returns
 * dependencies on private workspace packages. Such dependencies cannot be
 * resolved from the registry.
 *
 * @param {Record<string, unknown>} pkgJson
 * @param {Set<string>} privateNames names of private workspace packages
 * @returns {Array<{ field: string; name: string; spec: string }>}
 */
export function findPrivateDependencyViolations(pkgJson, privateNames) {
  const violations = [];
  for (const field of SHIPPED_DEP_FIELDS) {
    const deps = pkgJson[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (!privateNames.has(name) || typeof spec !== 'string') continue;
      violations.push({ field, name, spec });
    }
  }
  return violations;
}

const NON_REGISTRY_SPEC_RE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/|git(?:\+[a-z]+)?:|github:|gitlab:|bitbucket:|file:|link:)/i;
const NPM_ALIAS_RE = /^npm:(?:@[^/@]+\/)?[^@]+@/;
const LOCAL_PATH_SPEC_RE = /^(?:\.{1,2}\/|\/|~\/)/;
const GITHUB_SHORTHAND_RE = /^[^@/:\s]+\/[^/:\s]+(?:#.*)?$/;

/**
 * Returns true if `spec` installs from somewhere other than the npm registry:
 * a tarball URL, a git source, a local path, or GitHub shorthand
 * (`user/repo`, optionally `#ref`). The shorthand pattern excludes `@`, so
 * scoped registry specs never match. A published package with
 * such a dependency makes every consumer install depend on that host.
 *
 * Exported for unit tests.
 */
export function isNonRegistrySpec(spec) {
  if (typeof spec !== 'string') return false;
  const target = spec.replace(NPM_ALIAS_RE, '');
  return (
    NON_REGISTRY_SPEC_RE.test(target) ||
    LOCAL_PATH_SPEC_RE.test(target) ||
    GITHUB_SHORTHAND_RE.test(target)
  );
}

/**
 * Walks the dependency fields installed by package consumers and returns
 * every specifier {@link isNonRegistrySpec} flags.
 *
 * @param {Record<string, unknown>} pkgJson
 * @returns {Array<{ field: string; name: string; spec: string }>}
 */
export function findNonRegistryDependencies(pkgJson) {
  const violations = [];
  for (const field of SHIPPED_DEP_FIELDS) {
    const deps = pkgJson[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (isNonRegistrySpec(spec)) violations.push({ field, name, spec });
    }
  }
  return violations;
}

function readPackedManifest(tgzPath) {
  const out = execFileSync('tar', ['-xzOf', tgzPath, 'package/package.json'], {
    encoding: 'utf-8',
  });
  return JSON.parse(out);
}

const VERSION_TYPE_RE = /^type ComposerVersion = ['"]([^'"]*)['"];$/gm;

/** The versions that the `ComposerVersion` types in the declaration files of a tarball name. */
export function versionTypesIn(declarations) {
  return [...declarations.matchAll(VERSION_TYPE_RE)].map(([, version]) => version);
}

function readPackedDeclarations(tgzPath) {
  const tar = (...args) =>
    execFileSync('tar', args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  const declarations = tar('-tzf', tgzPath)
    .split('\n')
    .filter((path) => /^package\/dist\/.*\.d\.mts$/.test(path));
  return declarations.length === 0 ? '' : tar('-xzOf', tgzPath, ...declarations);
}

function listPublishablePackageDirs() {
  const out = execFileSync('node', ['scripts/list-publishable-packages.mjs'], {
    encoding: 'utf-8',
  });
  return out
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => p.replace(/^\.\//, ''));
}

/**
 * Returns the package names that belong to this pnpm workspace, split into
 * all names and private names, via `pnpm list -r --depth -1 --json`. This is
 * the membership source used instead of a name-prefix heuristic, since the
 * `@prisma/` npm scope is shared with external packages that are not part of
 * this workspace.
 *
 * @returns {{ names: Set<string>; privateNames: Set<string> }}
 */
function listWorkspacePackages() {
  const out = execFileSync('pnpm', ['list', '-r', '--depth', '-1', '--json'], {
    encoding: 'utf-8',
  });
  const parsed = JSON.parse(out);
  const names = new Set();
  const privateNames = new Set();
  for (const pkg of parsed) {
    if (pkg?.name) {
      names.add(pkg.name);
      if (pkg.private === true) {
        privateNames.add(pkg.name);
      }
    }
  }
  return { names, privateNames };
}

/**
 * Packs every workspace package into `destDir`. Returns 0 on success and
 * a non-zero exit code on failure so the caller can release any temp
 * resources (notably the tmpdir used as `destDir`) before exiting.
 *
 * @param {string} destDir
 * @returns {number}
 */
export function packAll(destDir) {
  // Pack every workspace package in one shot. We over-pack (private
  // packages get tarballs too) but that's cheap and lets us avoid the
  // per-package invocation overhead. The gate filters down to publishables
  // when reading.
  const result = spawnSync(
    'pnpm',
    ['-r', '--workspace-concurrency=8', 'pack', '--pack-destination', destDir],
    {
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  if (result.status !== 0) {
    process.stderr.write(`\npnpm -r pack failed with exit code ${result.status}\n`);
    return result.status ?? 1;
  }
  return 0;
}

function tarballNameFor(pkgName, version) {
  // Mirrors pnpm pack's default naming: `<name>-<version>.tgz` with the
  // package's `/` rewritten to `-` and the leading scope `@` dropped.
  // (e.g. `@prisma/composer-cloud@1.2.3` → `prisma-composer-cloud-1.2.3.tgz`).
  return `${pkgName.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`;
}

const DEFAULT_IO = {
  packAll,
  listPublishablePackageDirs,
  listWorkspacePackages,
  readPackedManifest,
  readPackedDeclarations,
  readPackageJson: (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')),
  readdirSync,
  mkdtemp: () => mkdtempSync(join(tmpdir(), 'pn-publish-check-')),
  rm: (path) => rmSync(path, { recursive: true, force: true }),
  stdoutWrite: (s) => process.stdout.write(s),
  stderrWrite: (s) => process.stderr.write(s),
};

/**
 * Runs the publish-deps gate. Pure with respect to its `io` seam — the
 * default uses `pnpm pack`, the workspace fs, and `process.{stdout,stderr}`,
 * but tests can stub each leg to exercise the failure-path cleanup
 * without packing real tarballs.
 *
 * Always returns a numeric exit code; the caller is responsible for the
 * single `process.exit(...)` so finally-blocks (here, tmpdir cleanup)
 * always run.
 *
 * @param {object} [options]
 * @param {string[]} [options.argv]
 * @param {Partial<typeof DEFAULT_IO>} [options.io]
 * @returns {number}
 */
export function runCheck({ argv = process.argv.slice(2), io = {} } = {}) {
  const {
    packAll: pack,
    listPublishablePackageDirs: listDirs,
    listWorkspacePackages: listPackages,
    readPackedManifest: readPacked,
    readPackedDeclarations: readDeclarations,
    readPackageJson,
    readdirSync: readDir,
    mkdtemp,
    rm,
    stdoutWrite,
    stderrWrite,
  } = { ...DEFAULT_IO, ...io };
  const args = new Set(argv);
  const json = args.has('--json');

  const dirs = listDirs();
  const { names: internalNames, privateNames } = listPackages();
  const dest = mkdtemp();

  try {
    stderrWrite(
      `Packing ${dirs.length} publishable packages (and any private workspace siblings) → ${dest}\n`,
    );
    const packExitCode = pack(dest);
    if (packExitCode !== 0) {
      return packExitCode;
    }

    const tarballs = new Set(readDir(dest).filter((f) => f.endsWith('.tgz')));
    /**
     * @type {Array<{
     *   pkg: string;
     *   tarball: string;
     *   leaks: ReturnType<typeof findLeaks>;
     *   pnPinViolations: ReturnType<typeof findPnPinViolations>;
     *   privateDependencyViolations: ReturnType<typeof findPrivateDependencyViolations>;
     *   nonRegistryDependencies: ReturnType<typeof findNonRegistryDependencies>;
     *   wrongVersionTypes: string | undefined;
     * }>}
     */
    const offenders = [];

    for (const dir of dirs) {
      const sourcePkg = readPackageJson(dir);
      const tarballName = tarballNameFor(sourcePkg.name, sourcePkg.version);
      if (!tarballs.has(tarballName)) {
        stderrWrite(`warn: tarball not found for ${sourcePkg.name} (${tarballName})\n`);
        continue;
      }
      const packed = readPacked(join(dest, tarballName));
      const leaks = findLeaks(packed);
      const pnPinViolations = findPnPinViolations(packed, internalNames);
      const privateDependencyViolations = findPrivateDependencyViolations(packed, privateNames);
      const nonRegistryDependencies = findNonRegistryDependencies(packed);
      const versionTypes =
        packed.name === '@prisma/composer'
          ? versionTypesIn(readDeclarations(join(dest, tarballName))).join(', ')
          : packed.version;
      const wrongVersionTypes =
        versionTypes === packed.version ? undefined : versionTypes || 'none';
      if (
        leaks.length > 0 ||
        pnPinViolations.length > 0 ||
        privateDependencyViolations.length > 0 ||
        nonRegistryDependencies.length > 0 ||
        wrongVersionTypes !== undefined
      ) {
        offenders.push({
          pkg: sourcePkg.name,
          tarball: tarballName,
          leaks,
          pnPinViolations,
          privateDependencyViolations,
          nonRegistryDependencies,
          wrongVersionTypes,
        });
      }
    }

    if (json) {
      stdoutWrite(`${JSON.stringify({ ok: offenders.length === 0, offenders }, null, 2)}\n`);
    } else if (offenders.length === 0) {
      stderrWrite(
        `\nOK — no workspace:/catalog: leaks, internal-workspace-package pin violations, private workspace dependencies, URL/git/file: dependencies, or wrong version types in ${dirs.length} publishable packages.\n`,
      );
    } else {
      stderrWrite(
        `\nFAIL — ${offenders.length} publishable package(s) have publish-time violations:\n`,
      );
      for (const o of offenders) {
        stderrWrite(`\n  ${o.pkg}\n`);
        for (const l of o.leaks) {
          stderrWrite(`    [leak]     ${l.field}.${l.name} = ${l.spec}\n`);
        }
        for (const v of o.pnPinViolations) {
          stderrWrite(`    [pin]      ${v.field}.${v.name} = ${v.spec}\n`);
        }
        for (const v of o.privateDependencyViolations) {
          stderrWrite(`    [private]  ${v.field}.${v.name} = ${v.spec}\n`);
        }
        for (const v of o.nonRegistryDependencies) {
          stderrWrite(`    [source]   ${v.field}.${v.name} = ${v.spec}\n`);
        }
        if (o.wrongVersionTypes !== undefined) {
          stderrWrite(`    [version]  ComposerVersion = ${o.wrongVersionTypes}\n`);
        }
      }
      stderrWrite(
        '\n  [leak] specs are pnpm-internal (workspace:/catalog:) and break consumer installs.\n' +
          '         Publish via `pnpm publish` (which rewrites them) rather than `npm publish`,\n' +
          '         or convert the dependency to a real version range.\n' +
          "  [pin]  every dependency on one of the workspace's own packages, in\n" +
          '         dependencies/peer/optional, must be a single exact version `X.Y.Z` (a\n' +
          '         pre-release suffix is permitted). Carets, tildes, ranges, and wildcards\n' +
          '         are rejected so consumer installs see the exact internal package graph\n' +
          '         this release validated against.\n' +
          '  [private] private workspace packages are not published and cannot be installed\n' +
          '            by registry consumers. Move build-only dependencies to devDependencies\n' +
          '            or expose the required runtime code through a public package.\n' +
          '  [source] a URL, git or file: dependency makes every consumer install depend on\n' +
          '           that host. A pkg.alchemy.run URL is an Alchemy preview build: swap it for\n' +
          '           a registry release that contains the commit before publishing (see the\n' +
          '           upgrade-alchemy-effect skill, "Pinning an unreleased alchemy build").\n' +
          '  [version] the ComposerVersion type must be the version of the package, once.\n' +
          '            `scripts/set-version.ts` writes both; build after it, not before.\n',
      );
    }

    return offenders.length === 0 ? 0 : 1;
  } finally {
    rm(dest);
  }
}

export function main() {
  return runCheck();
}

// Only run `main` when invoked directly. Importing the module from a unit
// test (or any other tool) gets you the pure helpers (`findLeaks`,
// `isLeak`) without packing every workspace tarball.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main());
}
