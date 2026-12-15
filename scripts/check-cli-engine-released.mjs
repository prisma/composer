#!/usr/bin/env node
// Fails while any manifest, the root override or the lockfile names `@prisma/cli-engine` by anything but a released X.Y.Z, such as a pkg.pr.new preview: check-cli-engine-pin.mjs compares package manifests and resolved copies only, so a preview left in the root passes it.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE = '@prisma/cli-engine';
const RELEASED_VERSION = /^\d+\.\d+\.\d+$/;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const manifests = execFileSync('git', ['ls-files', '*package.json', ':!docs/design/**'], {
  cwd: repoRoot,
  encoding: 'utf-8',
})
  .split('\n')
  .filter((file) => file.length > 0);

const declarations = manifests.flatMap((file) => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, file), 'utf-8'));
  return [
    ['dependencies', pkg.dependencies],
    ['devDependencies', pkg.devDependencies],
    ['peerDependencies', pkg.peerDependencies],
    ['pnpm.overrides', pkg.pnpm?.overrides],
  ]
    .filter(([, specs]) => specs?.[ENGINE] !== undefined)
    .map(([field, specs]) => [`${file} ${field}`, specs[ENGINE]]);
});

const failures = declarations
  .filter(([, spec]) => !RELEASED_VERSION.test(spec))
  .map(([where, spec]) => `${where} declares ${ENGINE} as "${spec}", not a released X.Y.Z.`);
if (readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf-8').includes(`pkg.pr.new/${ENGINE}`)) {
  failures.push(`pnpm-lock.yaml resolves ${ENGINE} from a pkg.pr.new preview build.`);
}

if (failures.length > 0) {
  process.stderr.write(
    `FAIL — ${ENGINE} is not a released version:\n${failures.map((f) => `  - ${f}\n`).join('')}`,
  );
  process.exit(1);
}
process.stderr.write(
  `OK — all ${declarations.length} declarations of ${ENGINE} are a released version.\n`,
);
