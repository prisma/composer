/** A host adds its own check to `prisma deploy` by wrapping the real deploy operation the published family runs. */
import { afterAll, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CommandFamily } from '@prisma/cli-engine';
import { CliStructuredError, notOk } from '@prisma/cli-engine/protocol';
import { createTestCli, mintTestJwt } from '@prisma/cli-engine/testing';
import { createComposerFamily, realOperations } from '../src/exports/family.ts';

const CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-before-assemble-')));
afterAll(() => fs.rmSync(CWD, { recursive: true, force: true }));
fs.writeFileSync(path.join(CWD, 'prisma.config.ts'), '');
fs.writeFileSync(
  path.join(CWD, 'module.ts'),
  `import { appRoot } from ${JSON.stringify(import.meta.resolve('@prisma/composer'))};\n` +
    "export default appRoot('shop', () => {});\n",
);
fs.mkdirSync(path.join(CWD, 'node_modules/@prisma'), { recursive: true });
fs.symlinkSync(
  path.resolve(import.meta.dir, '../node_modules/@prisma/composer'),
  path.join(CWD, 'node_modules/@prisma/composer'),
);

test('the check gets the app name, and the host can answer with its own error in place of the translated one', async () => {
  const names: string[] = [];
  let refusal: CliStructuredError | undefined;
  const { deploy } = createComposerFamily({
    operations: {
      ...realOperations,
      deploy: (input, deps) =>
        realOperations.deploy(
          {
            ...input,
            beforeAssemble: async ({ name }) => {
              names.push(name);
              refusal = new CliStructuredError('PROJECT.LINK_MISMATCH', 'Linked elsewhere.', {
                nextActions: [
                  { kind: 'run-command', label: 'Relink', command: 'prisma project link proj_1' },
                ],
              });
              return notOk(
                Object.assign(new Error(refusal.message), {
                  code: refusal.code,
                  fix: 'Run prisma project link proj_1.',
                }),
              );
            },
          },
          deps,
        ),
    },
  }).commands;
  if (deploy?.kind !== 'result-command') throw new Error('the family ships deploy');
  const run = deploy.handler as (args: unknown, ctx: unknown) => Promise<unknown>;
  const commands: CommandFamily['commands'] = {
    deploy: {
      ...deploy,
      handler: async (args: unknown, ctx: unknown) => {
        const result = await run(args, ctx);
        return refusal === undefined ? result : notOk(refusal);
      },
    },
  };
  const family = createComposerFamily();
  const cli = createTestCli({
    commandFamilies: [family],
    commands: { ...family.commands, ...commands },
    groups: {
      deploy: { brief: 'Deploy the app.' },
      dev: { brief: 'Run the app on this machine.' },
      emulator: { brief: 'The local emulators on this machine.' },
    },
    config: {
      deploy: {
        entry: path.join(CWD, 'module.ts'),
        extensions: [],
        state: {
          extension: 'none',
          create: () => {
            throw new Error('a refused deploy reads no state');
          },
        },
      },
    },
    credential: {
      token: mintTestJwt({
        sub: 'user_1',
        workspace_id: 'ws_1',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
      refreshToken: undefined,
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });

  const result = await cli.run(['deploy', '--report', 'run.json', '--json'], { cwd: CWD });

  expect(names).toEqual(['shop']);
  expect(result.envelope).toMatchObject({
    ok: false,
    error: {
      code: 'PROJECT.LINK_MISMATCH',
      nextActions: [{ kind: 'run-command', command: 'prisma project link proj_1' }],
    },
  });
  expect(JSON.parse(fs.readFileSync(path.join(CWD, 'run.json'), 'utf8'))).toMatchObject({
    outcome: 'failed',
    failure: {
      code: 'PROJECT.LINK_MISMATCH',
      nextActions: [{ kind: 'user-choice', label: 'Run prisma project link proj_1.' }],
    },
  });
});
