#!/usr/bin/env node
// Regression check for TML-3158: a standalone `npm install` of the public
// packages must resolve exactly ONE `effect` — the version the packages pin —
// and alchemy's position in the tree must resolve that copy. It also asserts
// one copy each of `alchemy`, `@distilled.cloud/prisma` and
// `@distilled.cloud/core`: `@distilled.cloud/prisma` depends on
// `@distilled.cloud/core` too, and a second copy of it would give the bundled
// provider error classes the client does not share.
//
// Why: alchemy declares floating peer ranges on the effect ecosystem (`effect`
// itself, optional platform peers). Without exact, mutually consistent pins of
// the whole constellation in the public packages, npm installs a second
// `effect` and hoists it where alchemy resolves it — the first `prisma deploy`
// then dies inside a provider it never asked for, with a `TypeError` naming a
// combinator that version removed. pnpm in this workspace only warns, so the
// break is invisible in-repo; this check installs the real tarballs with real
// npm against the real registry.
//
// A third, adversarial shape puts an `effect` we did not pin where alchemy
// resolves it. In the field (0.6.0) that happened by hoisting: an app
// dependency whose own `effect` peer sat above our pin dragged its version to
// the root over our exact pins, with only a warning — empirically verified,
// and a peerDependency does not prevent it either. This shape builds the same
// end state with an npm `override` instead, because the hoisting route only
// reproduces while a suitable release exists relative to our pin, which made
// the check hostage to the registry. Nothing we declare can stop a consumer's
// tree going wrong, and Composer no longer checks the tree itself: a broken
// tree fails when `prisma.config.ts` is evaluated, because its `composer`
// section imports alchemy's providers. So every shape asserts on the thing
// that breaks, importing alchemy's provider tree from the installed app. The
// healthy shapes must import it cleanly, which proves the resolved `effect`
// genuinely satisfies alchemy; the adversarial shape must fail to import it.
// Every shape also imports the command family the `prisma` bin mounts, which
// must load in the broken tree too.
//
// The family ships in @prisma/composer-cli, so every shape
// installs the composer-cli tarball alongside the composer
// tarball — npm resolves composer-cli's exact `@prisma/composer` dependency
// against the co-installed tarball because the versions match, and the
// `@prisma/cli-engine` peer is auto-installed by npm from the registry.
//
// Requires the public packages to be built (`pnpm turbo build
// --filter=@prisma/composer --filter=@prisma/composer-cli
// --filter=@prisma/composer-prisma-cloud`) and network access to the npm
// registry.
//
// Usage: node scripts/check-npm-effect-resolution.mjs

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogVersion } from './pnpm-catalog.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const composerDir = join(repoRoot, 'packages/9-public/composer');
const composerCliDir = join(repoRoot, 'packages/9-public/composer-cli');
const prismaCloudDir = join(repoRoot, 'packages/9-public/composer-prisma-cloud');

/** Scratch dir holding the packed tarballs and the shape installs. */
let work;

const composerEffectSpec = JSON.parse(readFileSync(join(composerDir, 'package.json'), 'utf-8'))
  .dependencies.effect;
const pinnedEffect =
  composerEffectSpec === 'catalog:'
    ? catalogVersion(readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf-8'), 'effect')
    : composerEffectSpec;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pinnedEffect)) {
  fail(`@prisma/composer's effect dependency must be an exact version, got "${pinnedEffect}"`);
}

// alchemy declares `effect` and the platform adapters
// (`@effect/platform-*`, optional) as peers with `^` ranges. The public
// packages pin `effect` and the adapters exactly in `dependencies`, so a
// consumer's npm resolves our copy instead of the newest on the registry. The
// healthy shapes below install bare — no overrides — because that is how the
// unified `prisma` CLI and anyone who follows the guide installs us. They run
// under a timeout: when a floating package's newest release names an `effect`
// peer no published version satisfies, npm does not fail, it backtracks for
// hours (2026-09-11, `@effect/*@4.0.0-rc.114` with `effect` still at rc.113
// stalled every install of @prisma/cli until @effect/vitest was pinned).
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

// `process.exit` skips the normal-path cleanup, so a failure deliberately
// keeps the scratch installs and prints where they are for inspection.
function fail(message) {
  process.stderr.write(`\nFAIL — ${message}\n`);
  if (work !== undefined) {
    process.stderr.write(`Keeping the scratch installs for inspection: ${work}\n`);
  }
  process.exit(1);
}

function packInto(pkgDir, destDir) {
  // pnpm pack, not npm pack: it rewrites `workspace:` specifiers the way a
  // real publish does.
  execFileSync('pnpm', ['pack', '--pack-destination', destDir], {
    cwd: pkgDir,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const tarball = readdirSync(destDir).find(
    (f) => f.endsWith('.tgz') && !usedTarballs.has(join(destDir, f)),
  );
  if (!tarball) throw new Error(`pnpm pack produced no tarball for ${pkgDir}`);
  const path = join(destDir, tarball);
  usedTarballs.add(path);
  return path;
}
const usedTarballs = new Set();

/** Collects every distinct version of `pkg` in an `npm ls --json` tree. */
function collectVersions(node, pkg, found = new Map()) {
  for (const [name, child] of Object.entries(node.dependencies ?? {})) {
    if (name === pkg && child.version) {
      found.set(child.version, (found.get(child.version) ?? 0) + 1);
    }
    collectVersions(child, pkg, found);
  }
  return found;
}

// Packages no consumer install may contain: nothing Composer or alchemy loads
// at runtime needs them, and each one drags its own tree in (`vitest` brings
// `vite`, and `@alchemy.run/prisma`, which Composer carries its own copy of,
// brings the 149 MB `@distilled.cloud/aws`). They arrive only if a public
// package depends on them again.
const KEPT_OUT = [
  '@effect/vitest',
  'vitest',
  'vite',
  '@alchemy.run/prisma',
  '@distilled.cloud/aws',
];

/**
 * Asserts the install contains only what the shape needs: none of KEPT_OUT,
 * and the Prisma Management API client only when the Prisma Cloud package is
 * installed.
 */
function assertFootprint(label, appDir, npm, { prismaCloud }) {
  const [command, ...npmArgs] = npm;
  const tree = JSON.parse(
    execFileSync(command, [...npmArgs, 'ls', '--all', '--json'], {
      cwd: appDir,
      encoding: 'utf-8',
      maxBuffer: 256 * 1024 * 1024,
    }),
  );
  const present = (pkg) => collectVersions(tree, pkg).size > 0;
  const unwanted = KEPT_OUT.filter(present);
  if (unwanted.length > 0) {
    fail(
      `[${label}] the install contains ${unwanted.join(', ')}; a public package depends on something that pulls it in`,
    );
  }
  if (!prismaCloud && present('@distilled.cloud/prisma')) {
    fail(`[${label}] @distilled.cloud/prisma is installed without @prisma/composer-prisma-cloud`);
  }
}

/**
 * The npm on PATH, and npm 10 — the npm Node 22, our minimum release line,
 * bundles. npm 10 crashes on some trees npm 11 installs (`vitest@4.1.x`'s peers
 * fail with "Cannot read properties of null (reading 'edgesOut')").
 */
const CURRENT_NPM = ['npm'];
const NPM_10 = ['npx', '--yes', 'npm@10'];

/** Runs `npm install` for a scratch app; returns { appDir, status, output } instead of throwing so callers can judge HOW an install failed. */
function installApp(
  label,
  tarballs,
  extraDependencies = {},
  overrides = undefined,
  timeoutMs = undefined,
  npm = CURRENT_NPM,
) {
  const appDir = join(work, label);
  mkdirSync(appDir, { recursive: true });
  writeFileSync(
    join(appDir, 'package.json'),
    JSON.stringify({
      name: label,
      private: true,
      dependencies: extraDependencies,
      ...(overrides === undefined ? {} : { overrides }),
    }),
  );
  process.stderr.write(`\n[${label}] ${npm.join(' ')} install ${tarballs.length} tarball(s)...\n`);
  const [command, ...npmArgs] = npm;
  const result = spawnSync(
    command,
    [...npmArgs, 'install', '--no-audit', '--no-fund', ...tarballs],
    {
      cwd: appDir,
      encoding: 'utf-8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    },
  );
  const timedOut = result.error?.code === 'ETIMEDOUT';
  if (result.error && !timedOut) fail(`[${label}] failed to spawn npm: ${result.error}`);
  process.stderr.write(result.stderr ?? '');
  return {
    appDir,
    status: result.status,
    timedOut,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

/** The version of the `effect` that Node resolves from alchemy's installed position, plus its entry path. */
function effectSeenByAlchemy(label, appDir) {
  const alchemyDir = join(appDir, 'node_modules', 'alchemy');
  if (!existsSync(alchemyDir)) fail(`[${label}] alchemy is not installed`);
  const requireFromAlchemy = createRequire(join(alchemyDir, 'noop.js'));
  const entry = requireFromAlchemy.resolve('effect');
  let pkgDir = dirname(entry);
  while (!existsSync(join(pkgDir, 'package.json'))) pkgDir = dirname(pkgDir);
  const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf-8')).version;
  return { version, entry };
}

/**
 * The alchemy entries @prisma/composer itself loads for a deploy. A wrong
 * `effect` breaks these at import time, which is where a user meets it, when
 * `prisma.config.ts` is evaluated. The Prisma Cloud providers are left out:
 * they need platform peers only @prisma/composer-prisma-cloud installs.
 */
const ALCHEMY_PROBE = [
  "await import('alchemy');",
  "await import('alchemy/Output');",
  "await import('alchemy/Provider');",
  "await import('alchemy/Stack');",
].join(' ');

/**
 * The same import, for the adversarial shape: on failure it reports whether
 * the installed `effect` is what broke, decided by ./effect-blame.mjs.
 */
const ALCHEMY_BLAME_PROBE = `
import { blamesEffect } from ${JSON.stringify(new URL('./effect-blame.mjs', import.meta.url).href)};
try {
  ${ALCHEMY_PROBE}
} catch (error) {
  const effect = await import('effect');
  console.log(JSON.stringify({ message: String(error?.message ?? error), blamesEffect: blamesEffect(error, effect) }));
  process.exit(1);
}
`;

/** Imports alchemy's provider tree from the scratch app, as the app's own config would; returns { status, output }. */
function importAlchemy(label, appDir, probe = ALCHEMY_PROBE) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: appDir,
    encoding: 'utf-8',
  });
  if (result.error) fail(`[${label}] failed to spawn node for the alchemy import: ${result.error}`);
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Imports the command family from the scratch app, as the `prisma` bin does,
 * and prints whether it mounts `deploy`; returns { status, output }.
 */
function importFamily(label, appDir) {
  const probe =
    "const { createComposerFamily } = await import('@prisma/composer-cli/family');" +
    "console.log(`mounts deploy: ${Object.hasOwn(createComposerFamily().commands, 'deploy')}`);";
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: appDir,
    encoding: 'utf-8',
  });
  if (result.error) fail(`[${label}] failed to spawn node for the family import: ${result.error}`);
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Asserts the family imports from the installed tarballs and mounts `deploy`,
 * the command whose dependency graph `effect` affects. Finding the command is
 * what says the family was built, rather than that some module loaded; which
 * commands the family has is the family test's business.
 */
function assertFamilyImports(label, appDir, situation) {
  const family = importFamily(label, appDir);
  if (family.status !== 0 || !family.output.includes('mounts deploy: true')) {
    fail(
      `[${label}] @prisma/composer-cli/family did not import and mount deploy in ${situation} ` +
        `(exit ${family.status}); the family's static graph must not reach alchemy:\n${family.output}`,
    );
  }
}

async function checkShape(label, tarballs, npm = CURRENT_NPM) {
  const {
    appDir,
    status: installStatus,
    timedOut,
    output: installOutput,
  } = installApp(label, tarballs, {}, undefined, INSTALL_TIMEOUT_MS, npm);
  if (timedOut) {
    fail(
      `[${label}] npm install did not finish within ${INSTALL_TIMEOUT_MS / 1000}s. npm is ` +
        'backtracking over an effect-family package that alchemy ' +
        'declares with a floating range: it resolves to a version whose `effect` peer no ' +
        'published `effect` satisfies. Pin that package exactly in the public package that ' +
        "depends on alchemy (the platform peers @effect/platform-* sit in @prisma/composer-prisma-cloud's " +
        '`dependencies`). See skills-contrib/upgrade-alchemy-effect.',
    );
  }
  if (installStatus !== 0) {
    fail(`[${label}] npm install failed (exit ${installStatus}):\n${installOutput}`);
  }

  const [command, ...npmArgs] = npm;
  const tree = JSON.parse(
    execFileSync(command, [...npmArgs, 'ls', 'effect', '--all', '--json'], {
      cwd: appDir,
      encoding: 'utf-8',
    }),
  );
  const versions = collectVersions(tree, 'effect');
  process.stderr.write(`[${label}] effect versions in tree: ${[...versions.keys()].join(', ')}\n`);
  if (versions.size !== 1 || !versions.has(pinnedEffect)) {
    fail(
      `[${label}] expected exactly one effect@${pinnedEffect} in the npm tree, ` +
        `got: ${[...versions.keys()].join(', ') || '(none)'}`,
    );
  }

  const prismaCloudShape = label === 'composer-cli-and-prisma-cloud';
  for (const [name, required] of [
    ['alchemy', true],
    ['@distilled.cloud/prisma', prismaCloudShape],
    ['@distilled.cloud/core', prismaCloudShape],
  ]) {
    const copies = new Set(
      JSON.parse(
        execFileSync(command, [...npmArgs, 'query', `[name="${name}"]`], {
          cwd: appDir,
          encoding: 'utf-8',
        }),
      ).map((node) => node.path),
    );
    if (copies.size > 1 || (required && copies.size === 0)) {
      fail(
        `[${label}] expected ${required ? 'exactly' : 'at most'} one ${name} in the npm tree, ` +
          `got: ${[...copies].join(', ') || '(none)'}`,
      );
    }
  }

  const { version: resolvedVersion, entry: effectEntry } = effectSeenByAlchemy(label, appDir);
  process.stderr.write(`[${label}] alchemy resolves effect@${resolvedVersion} (${effectEntry})\n`);
  if (resolvedVersion !== pinnedEffect) {
    fail(`[${label}] alchemy resolves effect@${resolvedVersion}, expected ${pinnedEffect}`);
  }

  // Proof the resolved effect actually satisfies alchemy, not just that the
  // version string matches: a wrong effect blows up when alchemy's provider
  // tree is imported, which is what evaluating the app's prisma.config.ts does.
  const probe = importAlchemy(label, appDir);
  if (probe.status !== 0) {
    fail(`[${label}] alchemy's provider tree did not import in a healthy tree:\n${probe.output}`);
  }

  if (label === 'composer-cli-and-prisma-cloud') {
    // Importing the providers must add no signal handler: the CLI engine stays
    // the only SIGINT/SIGTERM listener (skills-contrib/upgrade-alchemy-effect).
    const providers = importAlchemy(
      label,
      appDir,
      "const count = () => ['SIGINT', 'SIGTERM', 'exit'].reduce((n, s) => n + process.listenerCount(s), 0);" +
        'const before = count();' +
        "await import('@prisma/composer-prisma-cloud/control');" +
        "if (count() !== before) { console.log('importing the providers added', count() - before, 'process listener(s)'); process.exit(1); }",
    );
    if (providers.status !== 0) {
      fail(`[${label}] Prisma Cloud providers did not import cleanly:\n${providers.output}`);
    }
  }

  assertFootprint(label, appDir, npm, { prismaCloud: label === 'composer-cli-and-prisma-cloud' });

  assertFamilyImports(label, appDir, 'a healthy tree');

  process.stderr.write(
    `[${label}] OK — single effect@${pinnedEffect} and single alchemy and Distilled packages, alchemy resolves that effect and imports, the family imports\n`,
  );
}

/**
 * A published `effect` that is NOT our pin. In the field the wrong copy arrived
 * by hoisting — an app dependency whose own `effect` peer differed from ours
 * dragged its version to the root. That mechanism only reproduces while a
 * suitable release exists relative to wherever our pin sits, which made the
 * test hostage to the registry. This shape builds the same end state directly,
 * with an override, so it keeps proving the thing that matters: when alchemy
 * resolves an `effect` we did not pin, importing alchemy fails, and the family
 * still imports.
 */
const WRONG_EFFECT = '4.0.0-beta.93';

async function checkAdversarialShape(tarballs) {
  const label = 'adversarial-wrong-effect';
  const { appDir, status, output } = installApp(label, tarballs, {}, { effect: WRONG_EFFECT });
  if (status !== 0) {
    // Also acceptable: npm refuses the conflicted install outright — but ONLY
    // when it actually failed on the dependency conflict. Any other failure
    // (registry outage, a bug here) must fail the check, not silently pass it.
    if (/ERESOLVE|Conflicting peer dependency|unable to resolve dependency tree/i.test(output)) {
      process.stderr.write(`[${label}] OK — npm refused the conflicting install\n`);
      return;
    }
    fail(`[${label}] npm install failed for a reason other than the conflict:\n${output}`);
  }

  const { version: resolvedVersion } = effectSeenByAlchemy(label, appDir);
  process.stderr.write(`[${label}] alchemy resolves effect@${resolvedVersion}\n`);
  if (resolvedVersion === pinnedEffect) {
    fail(
      `[${label}] the override did not take: alchemy still resolves our pinned ` +
        `effect@${pinnedEffect}, so this shape proves nothing. Point WRONG_EFFECT at a ` +
        'published version other than the pin.',
    );
  }

  const probe = importAlchemy(label, appDir, ALCHEMY_BLAME_PROBE);
  if (probe.status === 0) {
    fail(
      `[${label}] alchemy imported cleanly although it resolves effect@${resolvedVersion}, so ` +
        'this shape proves nothing. Point WRONG_EFFECT at a published version alchemy cannot load.',
    );
  }
  const verdict = probe.output
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .at(-1);
  if (verdict?.blamesEffect !== true) {
    fail(
      `[${label}] alchemy failed to import, but not because of effect, so this shape proves ` +
        `nothing about the wrong effect:\n${probe.output}`,
    );
  }
  process.stderr.write(
    `[${label}] alchemy fails to import on effect, as expected: ${verdict.message}\n`,
  );

  // The family must still import in a tree this broken. Its static graph is
  // alchemy-free and effect-free (scripts/check-family-static-graph.mjs proves
  // it against built output), so `prisma --help`, `--version` and grammar
  // errors never load the modules that cannot load.
  assertFamilyImports(label, appDir, 'a broken tree');

  process.stderr.write(
    `[${label}] OK — the broken tree fails at the alchemy import, and the family still imports\n`,
  );
}

work = mkdtempSync(join(tmpdir(), 'npm-effect-check-'));
try {
  const tarballDir = join(work, 'tarballs');
  mkdirSync(tarballDir, { recursive: true });
  const composerTgz = packInto(composerDir, tarballDir);
  const composerCliTgz = packInto(composerCliDir, tarballDir);
  const prismaCloudTgz = packInto(prismaCloudDir, tarballDir);

  await checkShape('composer-and-cli', [composerTgz, composerCliTgz]);
  await checkShape('composer-and-cli-npm10', [composerTgz, composerCliTgz], NPM_10);
  await checkShape('composer-cli-and-prisma-cloud', [composerTgz, composerCliTgz, prismaCloudTgz]);
  await checkAdversarialShape([composerTgz, composerCliTgz, prismaCloudTgz]);

  process.stderr.write(
    `\nOK — a bare npm install dedupes to a single effect@${pinnedEffect} in the healthy shapes, and ` +
      'alchemy fails to import in the adversarial tree.\n',
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
