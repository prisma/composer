/**
 * The family the `prisma` host mounts, and its `deploy` section driven
 * through the engine's own config machinery on a probe command, the wiring
 * `deploy` and `dev` depend on for `ctx.config`.
 */
import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { defineCommand, defineCommandFamily } from '@prisma/cli-engine';
import { notOk, ok } from '@prisma/cli-engine/protocol';
import { createTestCli } from '@prisma/cli-engine/testing';
import { FORMER_SECTION_NAME, readSection } from '../../composer-config.ts';
import { createComposerFamily, realOperations } from '../family.ts';
import { composerSection } from '../section.ts';

describe('createComposerFamily()', () => {
  test('the family carries the deploy section token', () => {
    expect(createComposerFamily().configSection).toBe(composerSection);
  });

  test('the family ships deploy, dev, dev url and dev stop — destroy and log are operations, not commands', () => {
    expect(Object.keys(createComposerFamily().commands).sort()).toEqual([
      'deploy',
      'dev',
      'dev stop',
      'dev url',
    ]);
  });

  test('a host may add commands to the family', () => {
    const extra = createComposerFamily().commands['dev url'];
    if (extra === undefined) throw new Error('no dev url command');
    expect(
      Object.keys(createComposerFamily({ commands: { 'emulator list': extra } }).commands).sort(),
    ).toEqual(['deploy', 'dev', 'dev stop', 'dev url', 'emulator list']);
  });

  test('the family redirects the retired --stage on deploy and the Prisma 7 dev subcommands and flags', () => {
    const redirects = createComposerFamily().redirects;
    expect(redirects[0]).toEqual({
      from: 'deploy',
      flag: 'stage',
      replacement: ['deploy --environment <name>'],
      reason: 'A place the app runs is now called an environment.',
      code: undefined,
      summary: undefined,
      help: undefined,
      docsUrl: undefined,
    });
    expect(
      redirects
        .slice(1)
        .map((redirect) => [redirect.code, redirect.from, redirect.flag])
        .sort(),
    ).toEqual(
      [
        ['CLI.V7_COMMAND', 'dev ls', undefined],
        ['CLI.V7_COMMAND', 'dev rm', undefined],
        ['CLI.V7_COMMAND', 'dev start', undefined],
        ['CLI.V7_FLAG', 'dev', 'dbPort'],
        ['CLI.V7_FLAG', 'dev', 'debug'],
        ['CLI.V7_FLAG', 'dev', 'port'],
        ['CLI.V7_FLAG', 'dev', 'shadowDbPort'],
        ['CLI.V7_FLAG', 'dev stop', 'debug'],
      ].sort(),
    );
  });

  test('a host’s redirects follow the family’s own', () => {
    const extra = { from: 'emulator ls', replacement: 'emulator list' };
    expect(createComposerFamily({ redirects: [extra] }).redirects.at(-1)).toMatchObject({
      from: 'emulator ls',
      replacement: ['emulator list'],
    });
  });

  test('the operations seam defaults to the real control operations', () => {
    expect(realOperations.deploy).toBeInstanceOf(Function);
    expect(realOperations.dev).toBeInstanceOf(Function);
    expect(realOperations.devUrl).toBeInstanceOf(Function);
    expect(realOperations.devStop).toBeInstanceOf(Function);
  });

  test('a host may substitute the operations', () => {
    const doubles = { ...realOperations, deploy: async () => notOk(new Error('unused')) };
    expect(() =>
      createComposerFamily({
        operations: doubles as unknown as typeof realOperations,
      }),
    ).not.toThrow();
  });
});

/**
 * The section token, driven through the engine's own config machinery on a
 * probe command. This is the wiring the commands depend on: without it, a
 * command declaring `needs.config` would receive nothing.
 */
const probe = defineCommand({
  help: { summary: 'Report the validated deploy section.' },
  needs: { config: composerSection },
  handler: async (_args, ctx) =>
    ok(
      ctx.present(
        { data: ctx.config },
        {
          human: () => [],
          stdout: () => [],
          json: () => ctx.config,
          next: () => [],
        },
      ),
    ),
});

function probeCli(sections: Record<string, unknown>) {
  return createTestCli({
    commandFamilies: [defineCommandFamily({ configSection: composerSection, commands: { probe } })],
    commands: { probe },
    config: sections,
  });
}

function composerConfig() {
  return {
    extensions: [{ id: 'ext-a', nodes: {}, providers: () => 'layer' }],
    state: { extension: 'ext-a', create: () => 'state' },
  };
}

/** The terminal result event of a `--json` run, which carries the error and its diagnostics. */
function resultEvent(result: { json: readonly unknown[] }) {
  return result.json.at(-1);
}

describe('the deploy section through the engine', () => {
  test('a valid section reaches the handler as the config file’s own descriptors', async () => {
    const composer = composerConfig();
    const result = await probeCli({ deploy: composer }).run(['probe', '--json']);
    expect(result.exitCode).toBe(0);
    expect(result.presented?.data).toEqual({
      value: composer,
      file: path.resolve(path.sep, 'prisma.config.ts'),
    });
    const data = result.presented?.data as { value: typeof composer };
    expect(data.value.extensions[0]).toBe(composer.extensions[0]);
    expect(data.value.state).toBe(composer.state);
  });

  /**
   * The engine calls the validator with `undefined` and an empty provenance
   * when no loaded file declares the section, so Composer's diagnostic rides
   * under the engine's own "section is missing" headline.
   */
  test('no section fails before the handler, with the section to write', async () => {
    const result = await probeCli({}).run(['probe', '--json']);
    expect(result.exitCode).not.toBe(0);
    expect(result.presented).toBeUndefined();
    expect(resultEvent(result)).toMatchObject({
      kind: 'result',
      envelope: {
        ok: false,
        error: {
          code: 'CLI.CONFIG_SECTION_INVALID',
          summary: "The 'deploy' section is missing: no loaded config file declares it.",
        },
        diagnostics: [
          {
            code: 'CONFIG.SECTION_MISSING',
            severity: 'error',
            summary: 'No loaded prisma.config.ts declares a `deploy` section.',
          },
        ],
      },
    });
  });

  test('a configPath section fails before the handler, naming the retired field', async () => {
    const result = await probeCli({
      deploy: { configPath: './prisma-composer.config.ts' },
    }).run(['probe', '--json']);
    expect(result.exitCode).not.toBe(0);
    expect(result.presented).toBeUndefined();
    expect(resultEvent(result)).toMatchObject({
      kind: 'result',
      envelope: {
        ok: false,
        error: { code: 'CLI.CONFIG_SECTION_INVALID' },
        diagnostics: [
          {
            code: 'CONFIG.FIELD_RETIRED',
            severity: 'error',
            where: { path: path.resolve(path.sep, 'prisma.config.ts') },
            meta: { field: 'configPath' },
          },
        ],
      },
    });
  });

  /**
   * prisma.config.ts files form a chain, discovered from cwd up to the repo
   * root. The engine's default would merge the section per key, so a nearer
   * file's `extensions` could combine with a farther file's `state`. The
   * section takes the nearest declaring file's section whole instead, so the
   * farther `state` must not appear, and the missing one is reported.
   */
  test('the nearest declaring file’s section wins whole over a farther one', async () => {
    const repo = path.resolve(path.sep, 'repo');
    const appDir = path.join(repo, 'apps', 'shop');
    const root = composerConfig();
    const nearer = { extensions: [{ id: 'ext-b', nodes: {} }] };
    const cli = createTestCli({
      commandFamilies: [
        defineCommandFamily({ configSection: composerSection, commands: { probe } }),
      ],
      commands: { probe },
      loadConfig: () =>
        Promise.resolve({
          files: [
            { path: path.join(appDir, 'prisma.config.ts'), sections: { deploy: nearer } },
            { path: path.join(repo, 'prisma.config.ts'), sections: { deploy: root } },
          ],
          diagnostics: [],
        }),
    });

    const result = await cli.run(['probe', '--json'], { cwd: appDir });

    expect(result.exitCode).not.toBe(0);
    expect(resultEvent(result)).toMatchObject({
      kind: 'result',
      envelope: {
        ok: false,
        diagnostics: [
          {
            code: 'CONFIG.FIELD_INVALID',
            where: { path: path.join(appDir, 'prisma.config.ts') },
            meta: { field: 'state' },
          },
        ],
      },
    });
  });

  test('a section declared only at the repo root reaches a command run below it', async () => {
    const repo = path.resolve(path.sep, 'repo');
    const appDir = path.join(repo, 'apps', 'shop');
    const root = composerConfig();
    const cli = createTestCli({
      commandFamilies: [
        defineCommandFamily({ configSection: composerSection, commands: { probe } }),
      ],
      commands: { probe },
      loadConfig: () =>
        Promise.resolve({
          files: [
            { path: path.join(appDir, 'prisma.config.ts'), sections: {} },
            { path: path.join(repo, 'prisma.config.ts'), sections: { deploy: root } },
          ],
          diagnostics: [],
        }),
    });

    const result = await cli.run(['probe', '--json'], { cwd: appDir });

    expect(result.exitCode).toBe(0);
    expect(result.presented?.data).toEqual({
      value: root,
      file: path.join(repo, 'prisma.config.ts'),
    });
  });

  test('a truly unknown section still fails the run', async () => {
    const result = await probeCli({ deploy: composerConfig(), tpyo: {} }).run(['probe']);
    expect(result.exitCode).not.toBe(0);
    expect(result.presented).toBeUndefined();
  });

  test('the engine reads the section only as `deploy`: `composer` alone is an unknown section until the host maps it', async () => {
    const result = await probeCli({ composer: composerConfig() }).run(['probe']);
    expect(result.exitCode).not.toBe(0);
    expect(result.presented).toBeUndefined();
  });
});

/** What a host does so a config that still names the section `composer` keeps working: it reads each file's sections with readSection. */
function hostMappedCli(sections: Record<string, unknown>) {
  const file = path.resolve(path.sep, 'prisma.config.ts');
  return createTestCli({
    commandFamilies: [defineCommandFamily({ configSection: composerSection, commands: { probe } })],
    commands: { probe },
    loadConfig: async () => {
      const read = readSection(sections, file);
      if (!read.ok) {
        const { code, summary, fix } = read.finding;
        return {
          files: [],
          diagnostics: [
            {
              section: null,
              diagnostic: {
                code,
                severity: 'error',
                summary,
                nextActions: [{ kind: 'edit-file', label: fix }],
              },
            },
          ],
        };
      }
      const { [FORMER_SECTION_NAME]: _former, ...rest } = sections;
      return {
        files: [
          {
            path: file,
            sections: read.section === undefined ? rest : { ...rest, deploy: read.section },
          },
        ],
        diagnostics: [],
      };
    },
  });
}

describe('the former section name through a host that maps it', () => {
  test('a config that names the section `composer` reaches the handler as one that names it `deploy`', async () => {
    const composer = composerConfig();
    const result = await hostMappedCli({ composer }).run(['probe', '--json']);
    expect(result.exitCode).toBe(0);
    expect(result.presented?.data).toEqual({
      value: composer,
      file: path.resolve(path.sep, 'prisma.config.ts'),
    });
  });

  test('a config that sets both `deploy` and `composer` fails before the handler with CONFIG.SECTION_TWICE', async () => {
    const result = await hostMappedCli({
      deploy: composerConfig(),
      composer: composerConfig(),
    }).run(['probe', '--json']);
    expect(result.exitCode).not.toBe(0);
    expect(result.presented).toBeUndefined();
    expect(JSON.stringify(resultEvent(result))).toContain('CONFIG.SECTION_TWICE');
  });
});
