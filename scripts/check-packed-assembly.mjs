#!/usr/bin/env node
// Packs @prisma/composer, installs the tarball in an empty app with pnpm 12, and assembles a
// node() and a nextjs() service with it, under Node and under Bun. Fails when:
// - the shipped copy of esbuild differs from the `esbuild` in our lockfile, or the
//   `@esbuild/*` packages are not the ones that version asks for;
// - the install runs into a package with an install script, which pnpm 11 and later refuse;
// - the app gets the `esbuild` package;
// - a service that imports a module that doesn't exist is assembled anyway;
// - an install without esbuild's program does not say so.
//
// Requires @prisma/composer to be built, and network access to the npm registry.
//
// Usage: node scripts/check-packed-assembly.mjs

import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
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

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const composerDir = join(repoRoot, 'packages/9-public/composer');
const work = mkdtempSync(join(tmpdir(), 'packed-assembly-'));
const app = join(work, 'app');

// `shell` because on Windows pnpm and npx are command files.
const run = (command, args, cwd) =>
  execFileSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, CI: 'true' },
  });

run('pnpm', ['pack', '--pack-destination', work], composerDir);
const tarball = readdirSync(work).find((file) => file.endsWith('.tgz'));
ok(tarball, 'pnpm pack wrote no tarball');

cpSync(join(repoRoot, 'scripts/fixtures/packed-assembly'), app, { recursive: true });
writeFileSync(
  join(app, 'package.json'),
  JSON.stringify({
    name: 'app',
    private: true,
    type: 'module',
    dependencies: { '@prisma/composer': `file:../${tarball}` },
  }),
);
run('npx', ['--yes', 'pnpm@12', 'install'], app);

const virtualStore = readdirSync(join(app, 'node_modules/.pnpm'));
deepStrictEqual(
  virtualStore.filter((name) => name.startsWith('esbuild@')),
  [],
  'the app got the esbuild package',
);

const installed = join(app, 'node_modules/@prisma/composer');
const source = dirname(
  createRequire(join(composerDir, 'package.json')).resolve('esbuild/package.json'),
);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
for (const file of ['lib/main.js', 'LICENSE.md']) {
  ok(
    readFileSync(join(installed, 'dist/esbuild', file)).equals(readFileSync(join(source, file))),
    `the shipped esbuild/${file} differs from the esbuild in our lockfile`,
  );
}
deepStrictEqual(
  readJson(join(installed, 'package.json')).optionalDependencies,
  readJson(join(source, 'package.json')).optionalDependencies,
  "@prisma/composer's optionalDependencies must be those of the esbuild it ships",
);

// Next names its output folder `.next`, which .gitignore covers, so it is written here.
const web = join(app, 'web');
mkdirSync(join(web, '.next/standalone'), { recursive: true });
writeFileSync(join(web, '.next/standalone/server.js'), '');
writeFileSync(
  join(web, '.next/required-server-files.json'),
  JSON.stringify({ relativeAppDir: '', config: { outputFileTracingRoot: web } }),
);

const RUNTIMES = ['node', 'bun'];
const assemble = (runtime, service) =>
  execFileSync(runtime, ['assemble.mjs', service], {
    cwd: app,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
const failureOf = (runtime, service) => {
  try {
    assemble(runtime, service);
  } catch (error) {
    return error.stderr;
  }
  return 'it was assembled';
};

for (const runtime of RUNTIMES) {
  strictEqual(assemble(runtime, 'api'), 'api is api\n');
  strictEqual(assemble(runtime, 'web'), 'web is web\n');
  match(failureOf(runtime, 'missing'), /Could not resolve "\.\/not-there\.ts"/);
}

for (const name of virtualStore.filter((entry) => entry.startsWith('@esbuild+'))) {
  rmSync(join(app, 'node_modules/.pnpm', name), { recursive: true });
}
for (const runtime of RUNTIMES) {
  match(failureOf(runtime, 'api'), /esbuild's program for \S+ is not installed/);
}

rmSync(work, { recursive: true, force: true, maxRetries: 5 });
console.log(
  `${process.platform}-${process.arch}: the packed @prisma/composer assembles node() and nextjs() services under Node and Bun, and stops at a missing import.`,
);
