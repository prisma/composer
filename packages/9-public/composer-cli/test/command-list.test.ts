/** What `prisma --help --json` says of each command: what prisma-cli's compatibility check reads. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createTestCli } from '@prisma/cli-engine/testing';
import { createComposerFamily } from '../src/exports/family.ts';
import {
  OUTPUT_SCHEMA_FILES,
  publishedSchema,
  RUN_REPORT_SCHEMA_FILE,
} from '../src/schema-files.ts';
import { SCHEMA_FILES } from '../src/schemas.ts';

interface ListedCommand {
  readonly commandPath: string;
  readonly maturity: string;
  readonly streams: boolean;
  readonly runsUntilStopped: boolean;
  readonly maySpawn: boolean;
  readonly promisedEvents: readonly string[];
  readonly outputSchema?: string;
  readonly exitCodes: readonly { readonly code: number; readonly meaning: string }[];
}

async function listedCommands(): Promise<readonly ListedCommand[]> {
  const family = createComposerFamily();
  const cli = createTestCli({
    commandFamilies: [family],
    commands: family.commands,
    groups: {
      deploy: { brief: 'Deploy the app.' },
      dev: { brief: 'Run the app on this machine.' },
      emulator: { brief: 'The local emulators on this machine.' },
    },
  });
  const run = await cli.run(['--help', '--json']);
  const envelope = run.envelope;
  if (envelope === undefined || !envelope.ok) throw new Error('expected the command list');
  const { commands } = envelope.result as { commands: ListedCommand[] };
  return commands;
}

const published = (path: keyof typeof OUTPUT_SCHEMA_FILES) =>
  publishedSchema(OUTPUT_SCHEMA_FILES[path]);

describe('the command list', () => {
  test('declares each command a preview, and how it prints, what it promises, its exit codes and where its result schema is', async () => {
    const declared = (await listedCommands()).map(
      ({
        commandPath,
        maturity,
        streams,
        runsUntilStopped,
        maySpawn,
        promisedEvents,
        outputSchema,
        exitCodes,
      }) => ({
        commandPath,
        maturity,
        streams,
        runsUntilStopped,
        maySpawn,
        promisedEvents,
        outputSchema,
        exitCodes,
      }),
    );

    expect(declared).toEqual([
      {
        commandPath: 'deploy',
        maturity: 'preview',
        streams: true,
        runsUntilStopped: false,
        maySpawn: false,
        promisedEvents: [],
        outputSchema: published('deploy'),
        exitCodes: [{ code: 4, meaning: 'Deployed, but the run report could not be written' }],
      },
      {
        commandPath: 'deploy list',
        maturity: 'preview',
        streams: false,
        runsUntilStopped: false,
        maySpawn: false,
        promisedEvents: [],
        outputSchema: published('deploy list'),
        exitCodes: [],
      },
      {
        commandPath: 'dev',
        maturity: 'preview',
        streams: true,
        runsUntilStopped: true,
        maySpawn: true,
        promisedEvents: ['endpoint'],
        outputSchema: published('dev'),
        exitCodes: [],
      },
      {
        commandPath: 'dev stop',
        maturity: 'preview',
        streams: false,
        runsUntilStopped: false,
        maySpawn: false,
        promisedEvents: [],
        outputSchema: published('dev stop'),
        exitCodes: [],
      },
      {
        commandPath: 'dev url',
        maturity: 'preview',
        streams: false,
        runsUntilStopped: false,
        maySpawn: false,
        promisedEvents: [],
        outputSchema: published('dev url'),
        exitCodes: [],
      },
      {
        commandPath: 'emulator list',
        maturity: 'preview',
        streams: false,
        runsUntilStopped: false,
        maySpawn: false,
        promisedEvents: [],
        outputSchema: published('emulator list'),
        exitCodes: [],
      },
    ]);
  });

  test('every command is preview until Composer is GA (ADR-0072)', async () => {
    const commands = await listedCommands();

    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter(({ maturity }) => maturity !== 'preview')).toEqual([]);
  });

  test('every schema a command names, and the run report schema, is written at build and exported', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const files = [...Object.values(OUTPUT_SCHEMA_FILES), RUN_REPORT_SCHEMA_FILE];

    expect(Object.keys(SCHEMA_FILES).sort()).toEqual([...files].sort());
    expect(
      Object.entries(manifest.exports).filter(([entry]) => entry.startsWith('./cli/')),
    ).toEqual(files.map((file) => [`./cli/${file}`, `./dist/cli/${file}`]));
  });
});
