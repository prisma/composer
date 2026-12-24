import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertBundleSymlinksStayInside } from './bundle-paths.ts';
import { isEnvFileName, leaveOutEnvFiles } from './env-files.ts';

const roots: string[] = [];

function makeBundle(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-files-'));
  roots.push(root);
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

const filesIn = (root: string): string[] =>
  fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .map((relative) => relative.split(path.sep).join('/'))
    .sort();

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test('an env file is named .env or starts with .env.', () => {
  const names = [
    '.env',
    '.env.production',
    '.env.example',
    '.envrc',
    'env',
    'prod.env',
    '.environment',
  ];

  expect(names.filter(isEnvFileName)).toEqual(['.env', '.env.production', '.env.example']);
});

describe('leaveOutEnvFiles()', () => {
  test('removes env files at any depth, inside node_modules and as folders, and keeps everything else', async () => {
    const root = makeBundle({
      'server.js': '',
      '.env': 'A=1',
      '.envrc': 'kept',
      'apps/web/.env.production': 'A=1',
      'node_modules/db/.env': 'A=1',
      'node_modules/db/index.js': '',
      'config/.env.d/one': 'A=1',
      'config/prod.env': 'kept',
    });

    await leaveOutEnvFiles(root);

    expect(filesIn(root)).toEqual([
      '.envrc',
      'config/prod.env',
      'node_modules/db/index.js',
      'server.js',
    ]);
  });

  test('removes a symlink named .env and keeps its target', async () => {
    const root = makeBundle({ 'config/shared': 'LINKED=1' });
    fs.symlinkSync(path.join('config', 'shared'), path.join(root, '.env'), 'file');

    await leaveOutEnvFiles(root);

    expect(filesIn(root)).toEqual(['config/shared']);
    expect(fs.readFileSync(path.join(root, 'config', 'shared'), 'utf8')).toBe('LINKED=1');
  });

  test('removes a symlink that leaves the bundle or dangles, without touching its target', async () => {
    const outside = makeBundle({ '.env': 'OUTSIDE=1' });
    const root = makeBundle({ 'server.js': '' });
    fs.symlinkSync(path.join(outside, '.env'), path.join(root, '.env'), 'file');
    fs.symlinkSync('missing', path.join(root, '.env.production'), 'file');

    await leaveOutEnvFiles(root);

    expect(filesIn(root)).toEqual(['server.js']);
    expect(filesIn(outside)).toEqual(['.env']);
  });

  test.each([
    ['.env', 'link'],
    ['.env.d/one', 'link'],
  ])('a link to the left-out %s is refused with an error that says why', async (file, link) => {
    const root = makeBundle({ [file]: 'A=1' });
    fs.symlinkSync(file, path.join(root, link), 'file');

    await leaveOutEnvFiles(root);

    await expect(assertBundleSymlinksStayInside(root)).rejects.toThrow(
      `the symlink ${path.join(root, link)} points at ${path.normalize(file)}, an env file that Composer leaves out of the bundle.`,
    );
  });

  test('removes a symlinked folder named .env and keeps what the folder holds', async () => {
    const root = makeBundle({ 'config/one': '1' });
    fs.symlinkSync('config', path.join(root, '.env'), 'dir');

    await leaveOutEnvFiles(root);

    expect(filesIn(root)).toEqual(['config/one']);
  });
});
