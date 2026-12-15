#!/usr/bin/env node
// Compares @internal/prisma-provider with the published package it was copied
// from, or two published versions of that package with each other. Differences
// are expected, so this is not a CI check.
//
//   node scripts/compare-prisma-provider.mjs [version]
//     What we changed, as patches with the paths of Alchemy's repository. The version defaults to
//     the one the copy came from, recorded in the package's `upstream` field.
//   node scripts/compare-prisma-provider.mjs <from> <to>
//     What Alchemy changed between two versions in the files we copied, and
//     the files it added.

import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(repoRoot, 'packages/1-prisma-cloud/0-lowering/prisma-provider');
const workDir = join(repoRoot, 'wip/compare-prisma-provider');
const SOURCE_PATH = 'packages/prisma/src';
const NOTICE = '// Modified by Prisma:';
const TAG_FILE = 'Providers.ts';

const treeOf = (root, side) => join(root, side, SOURCE_PATH);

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
 * The diff of `file` from `<root>/a` to `<root>/b`, with the paths of Alchemy's repository. Empty when they are the same.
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
  if (diff.status !== 0 && diff.status !== 1) {
    throw new Error(`git diff failed for ${file}: ${diff.stderr}`);
  }
  return diff.stdout;
}

const listOf = (title, entries) =>
  [`\n${title} (${entries.length}):`, ...entries.map((entry) => `  ${entry}`), ''].join('\n');

const patchesOf = (root, files) =>
  files
    .map((file) => patchOf(root, file))
    .filter((patch) => patch !== '')
    .map((patch) => `\n${patch}`)
    .join('');

const TESTS_NOTE = '\nTests are not compared: the published package has none.\n';

/**
 * What we changed, from Alchemy's tree at `<root>/a` to our copy at `<root>/b`.
 * Removes our notice lines from `<root>/b`, so the patches do not hold them.
 * @param {string} root
 * @param {string} spec
 */
export function reportOurChanges(root, spec) {
  const [theirs, ours] = [treeOf(root, 'a'), treeOf(root, 'b')];
  const { identical, changed, added, removed } = compareSources(theirs, ours);
  const listed = changed.map((file) => {
    if (file === TAG_FILE) return `${file} (no diff: ours is only a tag, so it is never sent)`;
    const path = join(ours, file);
    const content = readFileSync(path, 'utf-8');
    if (!content.startsWith(NOTICE)) return file;
    writeFileSync(path, content.slice(content.indexOf('\n') + 1));
    return `${file} (our notice line is left out of the diff)`;
  });
  return [
    `From ${spec} to our copy: ${identical.length} files are identical.\n`,
    listOf('Changed by us', listed),
    listOf('Only in our copy', added),
    `\n${removed.length} of their files are not in our copy.\n`,
    TESTS_NOTE,
    patchesOf(
      root,
      changed.filter((file) => file !== TAG_FILE),
    ),
  ].join('');
}

/**
 * What Alchemy changed in the files we copied, from `<root>/a` to `<root>/b`.
 * @param {string} root
 * @param {string} versions
 * @param {string[]} copiedFiles
 */
export function reportTheirChanges(root, versions, copiedFiles) {
  const { changed, added, removed } = compareSources(treeOf(root, 'a'), treeOf(root, 'b'));
  const copied = (files) => files.filter((file) => copiedFiles.includes(file));
  return [
    `From ${versions}, in the files we copied:\n`,
    listOf('Changed by Alchemy', copied(changed)),
    listOf('Removed by Alchemy', copied(removed)),
    listOf('New files, copied or not', added),
    TESTS_NOTE,
    patchesOf(root, copied(changed)),
  ].join('');
}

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
  cpSync(join(download, 'package/src'), treeOf(workDir, side), { recursive: true });
}

function main() {
  const { upstream } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8'));
  const [from = upstream.version, to] = process.argv.slice(2);
  const ours = join(packageDir, 'src');
  const spec = `${upstream.name}@${from}`;

  rmSync(workDir, { recursive: true, force: true });
  fetchPublished(spec, 'a');
  if (to === undefined) {
    cpSync(ours, treeOf(workDir, 'b'), { recursive: true });
    process.stdout.write(reportOurChanges(workDir, spec));
  } else {
    fetchPublished(`${upstream.name}@${to}`, 'b');
    process.stdout.write(reportTheirChanges(workDir, `${spec} to ${to}`, sourceFiles(ours)));
  }
}

if (process.argv[1] === import.meta.filename) main();
