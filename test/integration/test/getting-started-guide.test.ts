/** The app a reader copies from docs/guides/getting-started.md passes its type check. */
import { afterAll, describe, expect, test } from 'bun:test';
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

describe('docs/guides/getting-started.md', () => {
  afterAll(() => fs.rmSync(appDir, { recursive: true, force: true }));

  test('the app on the page passes tsc with the tsconfig.json on the page', () => {
    fs.rmSync(appDir, { recursive: true, force: true });
    const files = filesOnThePage(read('docs/guides/getting-started.md')).filter(
      ({ file }) => file !== 'package.json',
    );
    expect(files.map(({ file }) => file).sort()).toEqual([
      'module.ts',
      'prisma.config.ts',
      'src/gateway/server.ts',
      'src/gateway/service.ts',
      'src/quotes/contract.ts',
      'src/quotes/server.ts',
      'src/quotes/service.ts',
      'tsconfig.json',
    ]);
    for (const { file, code } of files) {
      const target = path.join(appDir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, code);
    }

    const tsc = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc')], {
      cwd: appDir,
      encoding: 'utf8',
    });

    expect(tsc.stdout + tsc.stderr).toBe('');
    expect(tsc.status).toBe(0);
  }, 120_000);
});

describe('the arktype a reader installs is one @prisma/composer accepts', () => {
  const accepted: string = JSON.parse(read('packages/9-public/composer/package.json'))
    .peerDependencies.arktype;

  // The type check above uses the workspace's arktype, so it can't notice this.
  test.each(['docs/guides/getting-started.md', 'README.md'])('%s', (file) => {
    const commands = [...read(file).matchAll(/^pnpm add arktype(?:@(\S+))?.*$/gm)];
    expect(commands.length, `${file} has no "pnpm add arktype" line`).toBeGreaterThan(0);

    for (const [command, major = '9999'] of commands) {
      expect(
        /^\d+$/.test(major) && Bun.semver.satisfies(`${major}.9999.9999`, accepted),
        `${file}: "${command}" must install a major version of arktype that @prisma/composer accepts (${accepted})`,
      ).toBe(true);
    }
  });
});
