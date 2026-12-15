#!/usr/bin/env node
// Every place that names `@prisma/cli-engine` names a released, exact version: the three package
// manifests, the root's dependencies and pnpm override, and the lockfile. A preview build (a
// pkg.pr.new URL) is how Composer is developed against an unreleased engine, and this check keeps
// such a branch from merging: check-cli-engine-pin.mjs only compares the package manifests and the
// resolved copies, so a preview left in the root would install one consistent copy and pass it.
//
// Usage: node scripts/check-cli-engine-released.mjs

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE = '@prisma/cli-engine';
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const manifest = (file) => JSON.parse(readFileSync(join(repoRoot, file), 'utf-8'));
const root = manifest('package.json');
const declarations = [
  ['package.json pnpm.overrides', root.pnpm?.overrides?.[ENGINE]],
  ['package.json devDependencies', root.devDependencies?.[ENGINE]],
  ...[
    'packages/0-framework/3-tooling/cli/package.json',
    'packages/1-prisma-cloud/1-extensions/target/package.json',
    'packages/9-public/composer-cli/package.json',
  ].flatMap((file) => {
    const pkg = manifest(file);
    return ['dependencies', 'devDependencies', 'peerDependencies'].map((field) => [
      `${file} ${field}`,
      pkg[field]?.[ENGINE],
    ]);
  }),
];

const failures = declarations
  .filter(([, spec]) => spec !== undefined && !EXACT_VERSION.test(spec))
  .map(
    ([where, spec]) => `${where} declares ${ENGINE} as "${spec}", not a released exact version.`,
  );
if (readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf-8').includes(`pkg.pr.new/${ENGINE}`)) {
  failures.push(`pnpm-lock.yaml resolves ${ENGINE} from a pkg.pr.new preview build.`);
}

if (failures.length > 0) {
  process.stderr.write(
    `FAIL — ${ENGINE} is not a released version:\n${failures.map((f) => `  - ${f}\n`).join('')}`,
  );
  process.exit(1);
}
process.stderr.write(`OK — every declaration of ${ENGINE} is a released exact version.\n`);
