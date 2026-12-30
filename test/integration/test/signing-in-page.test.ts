/**
 * The code on the skill's pages about signing in fits together: applied to an app from
 * `npm create prisma`, it passes the type check. The app's own files are copies in
 * fixtures/create-prisma-next, so this doesn't notice when prisma/create-prisma changes them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import spawn from 'cross-spawn';
import { prismaBinDir } from './spawn-prisma.ts';

const integrationDir = path.resolve(import.meta.dir, '..');
const template = path.join(import.meta.dir, 'fixtures/create-prisma-next');
const skill = path.resolve(integrationDir, '../../skills/prisma-composer-core-concepts');
// Inside this package, so the app's imports resolve from the workspace's node_modules.
const appDir = path.join(integrationDir, 'wip', 'signing-in-app');

const readPage = (file: string) =>
  fs.readFileSync(path.join(skill, file), 'utf8').replaceAll('\r\n', '\n');
const page = readPage('signing-in.md');
const domainPage = readPage('signing-in-own-domain.md');

const write = (file: string, text: string) => {
  const target = path.join(appDir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
};
const readApp = (file: string) => fs.readFileSync(path.join(appDir, file), 'utf8');

function replaceOnce(file: string, before: string, after: string): string {
  const text = readApp(file);
  expect(text.split(before).length - 1, `how often ${file} contains:\n${before}`).toBe(1);
  return text.replace(before, () => after);
}

const wholeFiles = [...page.matchAll(/^```ts\n\/\/ (\S+)\n([\s\S]*?)^```$/gm)];
const diffsOn = (text: string) => [...text.matchAll(/^```diff\n# (\S+)\n([\s\S]*?)^```$/gm)];
const models = [
  ...page.matchAll(/^```prisma\n\/\/ src\/prisma\/contract\.prisma\b.*\n([\s\S]*?)^```$/gm),
].map(([, model]) => model);
const approve = /^```ts\n(export async function approve[\s\S]*?)^```$/m.exec(page)?.[1];

function applyDiff([, file = '', diff = '']: string[] = [], target = file) {
  if (target !== file) write(target, readApp(file));
  for (const hunk of diff.split('@@\n')) {
    const side = (sign: string) =>
      hunk
        .split('\n')
        .filter((line) => line.startsWith(' ') || line.startsWith(sign))
        .map((line) => line.slice(1))
        .join('\n');
    write(target, replaceOnce(target, side('-'), side('+')));
  }
}

function run(command: string, args: string[]) {
  const { status, stdout, stderr } = spawn.sync(command, args, { cwd: appDir, encoding: 'utf8' });
  return { status, output: `${stdout}${stderr}` };
}

describe('the pages about signing in, in skills/prisma-composer-core-concepts', () => {
  beforeAll(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    for (const file of fs.readdirSync(template, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.txt')) continue;
      write(file.slice(0, -'.txt'.length), fs.readFileSync(path.join(template, file), 'utf8'));
    }
  });
  afterAll(() => fs.rmSync(appDir, { recursive: true, force: true }));

  test('their files and changes make an app that passes tsc', () => {
    expect(wholeFiles.map(([, file]) => file)).toEqual([
      'module.ts',
      'service.ts',
      'src/app/api/auth/[...all]/route.ts',
      'src/lib/session.ts',
      'src/lib/accounts.ts',
      'src/app/members/actions.ts',
      'src/app/request-account/actions.ts',
    ]);
    for (const [, file = '', code = ''] of wholeFiles) write(file, code);

    const pageDiffs = diffsOn(page);
    expect(pageDiffs.map(([, file]) => file)).toEqual(['prisma.config.ts', 'src/prisma/db.ts']);
    for (const diff of pageDiffs) applyDiff(diff);
    const domainDiffs = diffsOn(domainPage);
    expect(domainDiffs.map(([, file]) => file)).toEqual(['module.ts']);
    applyDiff(domainDiffs[0], 'module-with-domain.ts');

    expect(models).toHaveLength(2);
    const contract = 'src/prisma/contract.prisma';
    write(contract, `${readApp(contract)}\n${models.join('\n')}`);

    expect(approve).toBeDefined();
    const actions = 'src/app/members/actions.ts';
    write(actions, `${readApp(actions)}\n${approve}`);

    const emit = run(path.join(prismaBinDir(integrationDir), 'prisma'), ['contract', 'emit']);
    expect(emit.status, emit.output).toBe(0);

    const tsc = run(process.execPath, [require.resolve('typescript/bin/tsc')]);
    expect(tsc.output).toBe('');
    expect(tsc.status).toBe(0);
  }, 120_000);

  test('every action for operators first checks that an operator calls it', () => {
    const actions = wholeFiles.find(([, file]) => file === 'src/app/members/actions.ts')?.[2];
    const code = `${actions}\n${approve}`;
    const functions = code.split(/^export async function /m).slice(1);
    expect(code.match(/^export\b/gm), 'every export is an `export async function`').toHaveLength(
      functions.length,
    );
    expect(functions.map((source) => source.slice(0, source.indexOf('(')))).toEqual([
      'addMember',
      'newLink',
      'approve',
    ]);
    for (const source of functions) {
      expect(source.split('\n')[1]).toBe('  await requireOperator();');
    }
  });
});
