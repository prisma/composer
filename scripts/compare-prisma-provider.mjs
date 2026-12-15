#!/usr/bin/env node
// Compares @internal/prisma-provider with the published package it was copied
// from, or two published versions of that package with each other. Differences
// are expected, so this is not a CI check.
//
//   node scripts/compare-prisma-provider.mjs [version]
//     What we changed, as a patch to Alchemy's source. The version defaults to
//     the one the copy came from, recorded in the package's `upstream` field.
//   node scripts/compare-prisma-provider.mjs <from> <to>
//     What Alchemy changed between two versions in the files we copied, and
//     the files it added.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(repoRoot, 'packages/1-prisma-cloud/0-lowering/prisma-provider');
const workDir = join(repoRoot, 'wip/compare-prisma-provider');
const SOURCE_PATH = 'packages/prisma/src';

/** Every file under `tree`, without `__tests__`, because the published package has no tests. */
export function sourceFiles(tree) {
  return readdirSync(tree, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(tree, join(entry.parentPath, entry.name)))
    .filter((file) => !file.split(sep).includes('__tests__'))
    .sort();
}

/**
 * Sorts every file of two source trees by what happened to it from `before` to `after`.
 * @param {string} before
 * @param {string} after
 */
export function compareSources(before, after) {
  const result = { identical: [], changed: [], added: [], removed: [] };
  for (const file of new Set([...sourceFiles(before), ...sourceFiles(after)].sort())) {
    const [old, current] = [join(before, file), join(after, file)];
    if (!existsSync(old)) result.added.push(file);
    else if (!existsSync(current)) result.removed.push(file);
    else if (readFileSync(old).equals(readFileSync(current))) result.identical.push(file);
    else result.changed.push(file);
  }
  return result;
}

/**
 * The diff of `file` from `<root>/a` to `<root>/b`, whose paths `git apply` accepts in Alchemy's repository.
 * @param {string} root
 * @param {string} file
 */
export function patchOf(root, file) {
  const paths = ['a', 'b'].map((side) => [side, SOURCE_PATH, file].join('/'));
  const diff = spawnSync(
    'git',
    ['--no-pager', 'diff', '--no-index', '--no-prefix', '--no-ext-diff', '--no-color', ...paths],
    { cwd: root, encoding: 'utf-8' },
  );
  if (diff.status !== 1) throw new Error(`git diff failed for ${file}: ${diff.stderr}`);
  return diff.stdout;
}

const treeOf = (side) => join(workDir, side, SOURCE_PATH);

function fetchPublished(spec, side) {
  const download = join(workDir, 'download', side);
  mkdirSync(download, { recursive: true });
  const [{ filename }] = JSON.parse(
    execFileSync('npm', ['pack', spec, '--json', '--pack-destination', download], {
      cwd: download,
      encoding: 'utf-8',
    }),
  );
  execFileSync('tar', ['-xzf', join(download, filename), '-C', download]);
  cpSync(join(download, 'package/src'), treeOf(side), { recursive: true });
}

function printList(title, files) {
  console.log(`\n${title} (${files.length}):`);
  for (const file of files) console.log(`  ${file}`);
}

function main() {
  const { upstream } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8'));
  const [from = upstream.version, to] = process.argv.slice(2);
  const ours = join(packageDir, 'src');

  rmSync(workDir, { recursive: true, force: true });
  fetchPublished(`${upstream.name}@${from}`, 'a');
  if (to === undefined) cpSync(ours, treeOf('b'), { recursive: true });
  else fetchPublished(`${upstream.name}@${to}`, 'b');

  const { identical, changed, added, removed } = compareSources(treeOf('a'), treeOf('b'));
  let diffed = changed;
  if (to === undefined) {
    console.log(
      `From ${upstream.name}@${from} to our copy: ${identical.length} files are identical.`,
    );
    printList('Changed by us', changed);
    printList('Only in our copy', added);
    console.log(`\n${removed.length} of their files are not in our copy.`);
  } else {
    const copied = new Set(sourceFiles(ours));
    diffed = changed.filter((file) => copied.has(file));
    console.log(`From ${upstream.name}@${from} to ${to}, in the files we copied:`);
    printList('Changed by Alchemy', diffed);
    printList(
      'Removed by Alchemy',
      removed.filter((file) => copied.has(file)),
    );
    printList('New files, copied or not', added);
  }
  console.log('\nTests are not compared: the published package has none.');

  for (const file of diffed) console.log(`\n${patchOf(workDir, file).trimEnd()}`);
}

if (process.argv[1] === import.meta.filename) main();
