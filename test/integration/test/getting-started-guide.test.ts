/** The app a reader copies from the first two guides passes its type check after each of them. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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

const writeFilesFrom = (guide: string) => {
  const files = filesOnThePage(read(guide));
  for (const { file, code } of files) {
    const target = path.join(appDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, code);
  }
  return files.map(({ file }) => file).sort();
};

const expectTypeCheckToPass = () => {
  const tsc = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc')], {
    cwd: appDir,
    encoding: 'utf8',
  });
  expect(tsc.stdout + tsc.stderr).toBe('');
  expect(tsc.status).toBe(0);
};

describe('the app passes tsc with the tsconfig.json on the page', () => {
  beforeAll(removeApp);
  afterAll(removeApp);

  test('after docs/guides/getting-started.md', () => {
    expect(writeFilesFrom('docs/guides/getting-started.md')).toEqual([
      'gateway/server.ts',
      'prisma.config.ts',
      'quotes/server.ts',
      'tsconfig.json',
    ]);
    expectTypeCheckToPass();
  }, 120_000);

  test('after docs/guides/add-a-contract.md, in the same folder', () => {
    expect(writeFilesFrom('docs/guides/add-a-contract.md')).toEqual([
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
test('docs/guides/add-a-contract.md installs an arktype that @prisma/composer accepts', () => {
  const accepted: string = JSON.parse(read('packages/9-public/composer/package.json'))
    .peerDependencies.arktype;
  const commands = [
    ...read('docs/guides/add-a-contract.md').matchAll(/^pnpm add arktype(?:@(\S+))?.*$/gm),
  ];
  expect(commands.length, 'the page has no "pnpm add arktype" line').toBeGreaterThan(0);

  for (const [command, major = '9999'] of commands) {
    expect(
      /^\d+$/.test(major) && Bun.semver.satisfies(`${major}.9999.9999`, accepted),
      `"${command}" must install a major version of arktype that @prisma/composer accepts (${accepted})`,
    ).toBe(true);
  }
});
