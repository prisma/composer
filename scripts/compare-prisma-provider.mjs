#!/usr/bin/env node
// Shows how @internal/prisma-provider differs from a published version of the
// package it was copied from. Run it before taking an upstream change, or to
// prepare one of ours as a patch for Alchemy. Differences are expected, so this
// is not a CI check.
//
// Usage: node scripts/compare-prisma-provider.mjs [version]
//   The version defaults to the one the copy came from, recorded in the
//   package's `upstream` field.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(repoRoot, 'packages/1-prisma-cloud/0-lowering/prisma-provider');
const workDir = join(repoRoot, 'wip/compare-prisma-provider');

/**
 * Sorts every file under `ours` by how it relates to the same path under `upstream`.
 * Leaves out `__tests__`, because the published package has no tests.
 * @param {string} ours
 * @param {string} upstream
 */
export function compareSources(ours, upstream) {
  const result = { identical: [], changed: [], onlyOurs: [] };
  const files = readdirSync(ours, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(ours, join(entry.parentPath, entry.name)))
    .filter((file) => !file.split(sep).includes('__tests__'))
    .sort();
  for (const file of files) {
    const theirs = join(upstream, file);
    if (!existsSync(theirs)) result.onlyOurs.push(file);
    else if (readFileSync(join(ours, file)).equals(readFileSync(theirs)))
      result.identical.push(file);
    else result.changed.push(file);
  }
  return result;
}

function fetchUpstream(spec) {
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const [{ filename }] = JSON.parse(
    execFileSync('npm', ['pack', spec, '--json', '--pack-destination', workDir], {
      cwd: workDir,
      encoding: 'utf-8',
    }),
  );
  execFileSync('tar', ['-xzf', join(workDir, filename), '-C', workDir]);
  return join(workDir, 'package/src');
}

function main() {
  const { upstream } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8'));
  const spec = `${upstream.name}@${process.argv[2] ?? upstream.version}`;
  const ours = join(packageDir, 'src');
  const theirs = fetchUpstream(spec);
  const { identical, changed, onlyOurs } = compareSources(ours, theirs);

  console.log(`Compared with ${spec}: ${identical.length} files are identical.`);
  console.log(`\nChanged (${changed.length}):`);
  for (const file of changed) console.log(`  ${file}`);
  console.log(`\nOnly in our copy (${onlyOurs.length}):`);
  for (const file of onlyOurs) console.log(`  ${file}`);
  console.log(
    '\nTests are not compared: the published package has none. src/__tests__/upstream was copied from packages/integration-tests/test/Prisma in the Alchemy repository.',
  );

  for (const file of changed) {
    console.log();
    const paths = [join(theirs, file), join(ours, file)].map((path) => relative(repoRoot, path));
    const diff = spawnSync('git', ['--no-pager', 'diff', '--no-index', '--', ...paths], {
      cwd: repoRoot,
      encoding: 'utf-8',
    });
    if (diff.status !== 1) throw new Error(`git diff failed for ${file}: ${diff.stderr}`);
    process.stdout.write(diff.stdout);
  }
}

if (process.argv[1] === import.meta.filename) main();
