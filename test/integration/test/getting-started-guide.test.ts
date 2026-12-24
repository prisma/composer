/** The app a reader copies from the first two guides passes its type check after each of them. */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const integrationDir = path.resolve(import.meta.dir, '..');
const repoRoot = path.resolve(integrationDir, '../..');
// Inside this package, so the app's imports resolve from its node_modules.
const appDir = path.join(integrationDir, 'wip', 'getting-started-app');

const read = (file: string) =>
  fs.readFileSync(path.join(repoRoot, file), 'utf8').replaceAll('\r\n', '\n');

const filesOnThePage = (page: string) =>
  [...page.matchAll(/^```(?:ts|jsonc)\n\/\/ (\S+)\n[\s\S]*?^```$/gm)].map(([block, file]) => ({
    file: file!,
    // Keeps the `// <file>` line, so tsc's line numbers are those of the block on the page.
    code: block.split('\n').slice(1, -1).join('\n'),
  }));

const removeApp = () => fs.rmSync(appDir, { recursive: true, force: true });

const gettingStarted = 'docs/guides/getting-started.md';
const addAContract = 'docs/guides/add-a-contract.md';

const writeFilesFrom = (guide: string) => {
  const files = filesOnThePage(read(guide));
  for (const { file, code } of files) {
    const target = path.join(appDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, code);
  }
  return files;
};

const namesOf = (files: { file: string }[]) => files.map(({ file }) => file).sort();

const expectTypeCheckToPass = () => {
  const tsc = spawnSync(
    process.execPath,
    [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'],
    {
      cwd: appDir,
      encoding: 'utf8',
    },
  );
  expect(tsc.stdout + tsc.stderr).toBe('');
  expect(tsc.status).toBe(0);
};

describe('the app passes tsc with the tsconfig.json on the page', () => {
  beforeEach(removeApp);
  afterAll(removeApp);

  test(`after ${gettingStarted}, with no schema library`, () => {
    const files = writeFilesFrom(gettingStarted);
    expect(namesOf(files)).toEqual([
      'gateway/server.ts',
      'prisma.config.ts',
      'quotes/server.ts',
      'shop/prisma.config.ts',
      'tsconfig.json',
    ]);
    // The workspace has schema libraries, so the type check would accept an import that a reader's can't.
    expect(namesOf(files.filter(({ code }) => /\b(?:arktype|zod|valibot)['"]/.test(code)))).toEqual(
      [],
    );
    expectTypeCheckToPass();
  }, 120_000);

  test(`after ${addAContract}, in the same folder`, () => {
    writeFilesFrom(gettingStarted);
    expect(namesOf(writeFilesFrom(addAContract))).toEqual([
      'gateway/server.ts',
      'gateway/service.ts',
      'module.ts',
      'prisma.config.ts',
      'quotes/contract.ts',
      'quotes/server.ts',
      'quotes/service.ts',
    ]);
    expectTypeCheckToPass();
  }, 120_000);
});

// The type check above uses the workspace's arktype, so it can't notice this.
describe('the arktype a reader installs is one @prisma/composer accepts', () => {
  const accepted: string = JSON.parse(read('packages/9-public/composer/package.json'))
    .peerDependencies.arktype;

  test.each([gettingStarted, addAContract])('%s', (guide) => {
    const commands = [...read(guide).matchAll(/pnpm add arktype(?:@([^\s`]+))?/g)];
    expect(commands.length, `${guide} has no "pnpm add arktype"`).toBeGreaterThan(0);

    for (const [command, major = '9999'] of commands) {
      expect(
        /^\d+$/.test(major) && Bun.semver.satisfies(`${major}.9999.9999`, accepted),
        `${guide}: "${command}" must install a major version of arktype that @prisma/composer accepts (${accepted})`,
      ).toBe(true);
    }
  });
});
