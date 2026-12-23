/** A host adds its own check to `prisma deploy` by wrapping the real deploy operation the published family runs. */
import { afterAll, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BeforeAssemble } from '@internal/cli/control';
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

const refusal = () =>
  new CliStructuredError('PROJECT.LINK_MISMATCH', 'Linked elsewhere.', {
    why: 'The name leads to another project.',
    nextActions: [{ kind: 'run-command', label: 'Relink', command: 'prisma project link proj_1' }],
  });

const checks: [string, BeforeAssemble][] = [
  ['returns', () => notOk(refusal())],
  [
    'throws',
    () => {
      throw refusal();
    },
  ],
];

test.each(checks)(
  "an engine error the host's check %s fails the command whole, and is in the run report",
  async (how, check) => {
    const names: string[] = [];
    const report = `${how}.json`;
    const family = createComposerFamily({
      operations: {
        ...realOperations,
        deploy: (input, deps) =>
          realOperations.deploy(
            {
              ...input,
              beforeAssemble: (app) => {
                names.push(app.name);
                return check(app);
              },
            },
            deps,
          ),
      },
    });
    const cli = createTestCli({
      commandFamilies: [family],
      commands: family.commands,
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

    const result = await cli.run(['deploy', '--report', report, '--json'], { cwd: CWD });

    const expected = {
      code: 'PROJECT.LINK_MISMATCH',
      summary: 'Linked elsewhere.',
      why: 'The name leads to another project.',
      nextActions: refusal().nextActions,
    };
    expect(names).toEqual(['shop']);
    expect(result.envelope).toMatchObject({ ok: false, error: expected });
    expect(JSON.parse(fs.readFileSync(path.join(CWD, report), 'utf8'))).toMatchObject({
      outcome: 'failed',
      failure: expected,
    });
  },
);
