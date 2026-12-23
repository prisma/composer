import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertBundleSymlinksStayInside } from './bundle-paths.ts';
import { isEnvFileName } from './env-file-name.ts';
import { leaveOutEnvFiles } from './env-files.ts';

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

    await leaveOutEnvFiles(root, root);

    expect(filesIn(root)).toEqual([
      '.envrc',
      'config/prod.env',
      'node_modules/db/index.js',
      'server.js',
    ]);
  });

  test('names the variables of the files a production server reads, each with the file whose value wins', async () => {
    const root = makeBundle({
      'app/.env.production.local': 'FIRST=1',
      'app/.env.local': 'FIRST=2\nSECOND=2',
      'app/.env.production': 'SECOND=3\nTHIRD=3',
      'app/.env': 'THIRD=4\nexport FOURTH="4"',
      'app/.env.example': 'EXAMPLE=1',
      'app/.env.development': 'DEVELOPMENT=1',
      '.env': 'ELSEWHERE=1',
    });

    expect(await leaveOutEnvFiles(root, path.join(root, 'app'))).toEqual([
      { name: 'FIRST', file: '.env.production.local' },
      { name: 'SECOND', file: '.env.local' },
      { name: 'THIRD', file: '.env.production' },
      { name: 'FOURTH', file: '.env' },
    ]);
  });

  test('names the first variable of a file that starts with a byte order mark', async () => {
    const root = makeBundle({ '.env': '\uFEFFSTRIPE_KEY=1' });

    expect(await leaveOutEnvFiles(root, root)).toEqual([{ name: 'STRIPE_KEY', file: '.env' }]);
  });

  test('does not name a variable in lower case', async () => {
    const root = makeBundle({ '.env': 'stripe_key=1\n_STRIPE_KEY=1' });

    expect(await leaveOutEnvFiles(root, root)).toEqual([{ name: '_STRIPE_KEY', file: '.env' }]);
  });

  test('does not name an empty variable, also when a file read later has a value for it', async () => {
    const root = makeBundle({
      '.env.production': 'SHADOWED=\nQUOTED=""',
      '.env': 'SHADOWED=1\nEMPTY=',
    });

    expect(await leaveOutEnvFiles(root, root)).toEqual([]);
  });

  // Node's `parseEnv` returns more text as names than Bun's, and `prisma` runs in Node.
  test.each([
    ['Bun', process.execPath],
    ['Node', 'node'],
  ])(
    'in %s, does not return a part of a value that holds a line break without quotes',
    (_, runtime) => {
      const root = makeBundle({
        '.env': [
          'PRIVATE_KEY=-----BEGIN PRIVATE KEY-----',
          'c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0',
          'c2VjcmV0cw==',
          'c2Vj+mV0cw==',
          'postgres://user:planted@db.example/app?sslmode=require',
          'c2VjcmV0LXRhaWw=="',
          'c2VjcmV0LXRhaWw=,',
          'JBSWY3DPEHPK3PXP====',
          'sk-live_abc-DEF=foo',
          '-----END PRIVATE KEY-----',
        ].join('\n'),
      });
      const module = pathToFileURL(path.join(import.meta.dir, 'env-files.ts')).href;
      const program = `import { leaveOutEnvFiles } from ${JSON.stringify(module)};
      const root = ${JSON.stringify(root)};
      console.log(JSON.stringify(await leaveOutEnvFiles(root, root)));`;

      const { stdout } = spawnSync(runtime, ['--input-type=module', '--eval', program], {
        encoding: 'utf8',
      });

      expect(JSON.parse(stdout)).toEqual([{ name: 'PRIVATE_KEY', file: '.env' }]);
    },
  );

  test('removes a symlink named .env, names the variables of its target and keeps the target', async () => {
    const root = makeBundle({ 'config/shared': 'LINKED=1' });
    fs.symlinkSync(path.join('config', 'shared'), path.join(root, '.env'), 'file');

    expect(await leaveOutEnvFiles(root, root)).toEqual([{ name: 'LINKED', file: '.env' }]);
    expect(filesIn(root)).toEqual(['config/shared']);
    expect(fs.readFileSync(path.join(root, 'config', 'shared'), 'utf8')).toBe('LINKED=1');
  });

  test('removes a symlink that leaves the bundle or dangles, without reading or touching its target', async () => {
    const outside = makeBundle({ '.env': 'OUTSIDE=1' });
    const root = makeBundle({ 'server.js': '' });
    fs.symlinkSync(path.join(outside, '.env'), path.join(root, '.env'), 'file');
    fs.symlinkSync('missing', path.join(root, '.env.production'), 'file');

    expect(await leaveOutEnvFiles(root, root)).toEqual([]);
    expect(filesIn(root)).toEqual(['server.js']);
    expect(filesIn(outside)).toEqual(['.env']);
  });

  test.each([
    ['.env', 'link'],
    ['.env.d/one', 'link'],
  ])('a link to the left-out %s is refused with an error that says why', async (file, link) => {
    const root = makeBundle({ [file]: 'A=1' });
    fs.symlinkSync(file, path.join(root, link), 'file');

    await leaveOutEnvFiles(root, root);

    await expect(assertBundleSymlinksStayInside(root)).rejects.toThrow(
      `the symlink ${path.join(root, link)} points at ${path.normalize(file)}, an env file that Composer leaves out of the bundle.`,
    );
  });

  test('removes a symlinked folder named .env and keeps what the folder holds', async () => {
    const root = makeBundle({ 'config/one': '1' });
    fs.symlinkSync('config', path.join(root, '.env'), 'dir');

    expect(await leaveOutEnvFiles(root, root)).toEqual([]);
    expect(filesIn(root)).toEqual(['config/one']);
  });
});
