/** `prisma dev` restarts itself in a new process when the running session no longer matches the files. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliStructuredError } from '@internal/foundation/errors';
import { notOk } from '@internal/foundation/result';
import type { EngineEvent } from '@prisma/cli-engine';
import { createTestCli, type ScriptedChildProgram } from '@prisma/cli-engine/testing';
import type { DevEvent } from '../../operations/dev.ts';
import { createOperationsDouble } from '../../testing/operations-double.ts';
import { DEV_RESTART_FILE } from '../commands/dev.ts';
import { createComposerFamily } from '../family.ts';
import { validComposerSection } from './fixtures/composer-section.ts';
import { mountAsHost } from './host-mount.ts';

const CONFIG_CHANGED: DevEvent = {
  kind: 'config-changed',
  file: '/repo/shop/prisma.config.ts',
  reason: 'file',
};
const RESTARTING = 'prisma.config.ts changed. Restarting dev.';
const STOP_STEP = "Stopping the app's services — emulators and data stay up";

const tmpDirs: string[] = [];
const timers: ReturnType<typeof setTimeout>[] = [];
afterEach(() => {
  for (const timer of timers.splice(0)) clearTimeout(timer);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setUp(devEvents: readonly DevEvent[], spawnScript?: ScriptedChildProgram) {
  const double = createOperationsDouble({
    devEndpoints: [{ address: 'shop.web', url: 'http://localhost:3000' }],
    devEvents,
  });
  const family = createComposerFamily({ operations: double.operations });
  const cli = createTestCli({
    commandFamilies: [family],
    ...mountAsHost(family),
    config: { deploy: validComposerSection() },
    ...(spawnScript === undefined ? {} : { spawnScript }),
  });
  return { double, cli };
}

const run = (
  cli: ReturnType<typeof setUp>['cli'],
  args: readonly string[],
  options: {
    readonly env?: Record<string, string>;
    readonly cwd?: string;
    readonly abortOn?: (event: EngineEvent) => boolean;
  } = {},
) => {
  const interrupt = new AbortController();
  return cli.run(['dev', '--entry', 'src/service.ts', ...args], {
    isTty: { stdout: true, stderr: true },
    cwd: options.cwd ?? '/repo/shop',
    abort: interrupt.signal,
    ...(options.env === undefined ? {} : { env: options.env }),
    onEvent: (event: EngineEvent) => {
      if (options.abortOn?.(event)) interrupt.abort();
    },
  });
};

const restarting = (event: EngineEvent) => event.kind === 'message' && event.text === RESTARTING;

describe('dev — restarting itself', () => {
  test('a config change stops the session, then runs this same command once in a new process', async () => {
    const { double, cli } = setUp([CONFIG_CHANGED], () => ({ exitCode: 130, signal: null }));

    const result = await run(cli, []);

    expect(result.spawns).toHaveLength(1);
    expect(result.spawns[0]).toMatchObject({
      command: process.execPath,
      args: [...process.execArgv, ...process.argv.slice(1)],
    });
    expect(result.spawns[0]?.envKeys).toContain(DEV_RESTART_FILE);
    const stopped = result.events.findIndex(
      (event) => event.kind === 'step-finished' && event.step === STOP_STEP,
    );
    expect(result.events.findIndex(restarting)).toBeGreaterThanOrEqual(0);
    expect(stopped).toBeGreaterThan(result.events.findIndex(restarting));
    expect(double.calls.dev).toHaveLength(1);
    expect(result.exitCode).toBe(130);
  });

  test('a restarted dev that asks for another restart runs again; one that ends without asking does not', async () => {
    let runs = 0;
    const { cli } = setUp([CONFIG_CHANGED], (request) => {
      runs += 1;
      const file = request.env[DEV_RESTART_FILE];
      if (runs === 1 && file !== undefined) fs.writeFileSync(file, '');
      return { exitCode: runs === 1 ? 0 : 130, signal: null };
    });

    const result = await run(cli, []);

    expect(result.spawns).toHaveLength(2);
    expect(result.exitCode).toBe(130);
  });

  test('a dev run as a restart keeps the data it would delete with --fresh, and asks for its next restart through the file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-restart-test-'));
    tmpDirs.push(dir);
    const restartFile = path.join(dir, 'restart');
    const { double, cli } = setUp([CONFIG_CHANGED]);

    const result = await run(cli, ['--fresh'], { env: { [DEV_RESTART_FILE]: restartFile } });

    expect(double.calls.dev[0]?.fresh).toBe(false);
    expect(result.spawns).toHaveLength(0);
    expect(fs.existsSync(restartFile)).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  test('Ctrl-C while the session stops for a restart ends dev without a restart', async () => {
    const { cli } = setUp([CONFIG_CHANGED]);

    const result = await run(cli, [], { abortOn: restarting });

    expect(result.spawns).toHaveLength(0);
    expect(result.exitCode).toBe(130);
  });

  test('Ctrl-C while a restarted dev runs settles ok with exit 130, not with the child status', async () => {
    const interrupt = new AbortController();
    const { cli } = setUp([CONFIG_CHANGED], () => {
      interrupt.abort();
      return { exitCode: 130, signal: null };
    });

    const result = await cli.run(['dev', '--entry', 'src/service.ts', '--json'], {
      isTty: { stdout: true, stderr: true },
      cwd: '/repo/shop',
      abort: interrupt.signal,
    });

    expect(result.spawns).toHaveLength(1);
    expect(result.exitCode).toBe(130);
    expect(result.envelope).toMatchObject({ ok: true, exitCode: 130, result: {} });
  });

  test('a restarted dev that fails while Ctrl-C stops it ends ok: false with DEV.STOP_FAILED and exit 130', async () => {
    const interrupt = new AbortController();
    const { cli } = setUp([CONFIG_CHANGED], () => {
      interrupt.abort();
      return { exitCode: 2, signal: null };
    });

    const result = await cli.run(['dev', '--entry', 'src/service.ts', '--json'], {
      isTty: { stdout: true, stderr: true },
      cwd: '/repo/shop',
      abort: interrupt.signal,
    });

    expect(result.exitCode).toBe(130);
    expect(result.envelope).toMatchObject({
      ok: false,
      exitCode: 130,
      error: { code: 'DEV.STOP_FAILED', meta: { exitCode: 2 } },
    });
  });

  test('a restart that fails is reported, and dev runs again when a file of the app changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-restart-test-'));
    tmpDirs.push(dir);
    const configFile = path.join(dir, 'prisma.config.ts');
    fs.writeFileSync(configFile, 'v1');
    let runs = 0;
    const { cli } = setUp([{ kind: 'config-changed', file: configFile, reason: 'file' }], () => {
      runs += 1;
      return { exitCode: runs === 1 ? 2 : 130, signal: null };
    });

    // The run can end before the timer fires, and afterEach then removes the directory.
    const result = await run(cli, [], {
      cwd: dir,
      abortOn: (event) => {
        if (event.kind === 'message' && event.text.startsWith('dev could not restart')) {
          timers.push(
            setTimeout(() => {
              if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'service.ts'), 'fixed');
            }, 50),
          );
        }
        return false;
      },
    });

    expect(result.events).toContainEqual({
      kind: 'message',
      severity: 'warn',
      text: 'dev could not restart. It tries again when a file of the app changes.',
    });
    expect(result.spawns).toHaveLength(2);
    expect(result.exitCode).toBe(130);
  });

  test('the restart message names what changed', async () => {
    const { cli } = setUp([
      { kind: 'config-changed', file: '/repo/shop/prisma.config.ts', reason: 'nodes' },
    ]);
    const text = 'A node was added to or removed from the app. Restarting dev.';

    const result = await run(cli, [], {
      abortOn: (event) => event.kind === 'message' && event.text === text,
    });

    expect(result.events).toContainEqual({
      kind: 'message',
      severity: 'warn',
      text,
      data: { restarting: { eventsOn: 'stderr' } },
    });
  });

  test('an app that changed while dev started restarts dev instead of failing it', async () => {
    const double = createOperationsDouble({
      dev: notOk(
        new CliStructuredError(
          'DEV.CHANGED_WHILE_STARTING',
          'A node was added to or removed from the app while dev started.',
        ),
      ),
    });
    const family = createComposerFamily({ operations: double.operations });
    const cli = createTestCli({
      commandFamilies: [family],
      ...mountAsHost(family),
      config: { deploy: validComposerSection() },
      spawnScript: () => ({ exitCode: 130, signal: null }),
    });

    const result = await run(cli, []);

    expect(result.events).toContainEqual({
      kind: 'message',
      severity: 'warn',
      text: 'A node was added to or removed from the app while dev started. Restarting dev.',
      data: { restarting: { eventsOn: 'stderr' } },
    });
    expect(result.spawns).toHaveLength(1);
    expect(result.exitCode).toBe(130);
  });

  test('an app that changes each time dev starts waits for an edit after three restarts', async () => {
    const { cli } = setUp([CONFIG_CHANGED], (request) => {
      const file = request.env[DEV_RESTART_FILE];
      if (file !== undefined) fs.writeFileSync(file, 'starting');
      return { exitCode: 0, signal: null };
    });

    const result = await run(cli, [], {
      abortOn: (event) =>
        event.kind === 'message' && event.text.startsWith('The app changed each time'),
    });

    expect(result.spawns).toHaveLength(3);
  });

  test('under --json, the last framed event before a restart says dev restarts, why, and that its events go to stderr', async () => {
    const { cli } = setUp([CONFIG_CHANGED], () => ({ exitCode: 130, signal: null }));

    const result = await run(cli, ['--json']);

    const restartFrame = result.json.find(
      (frame) => 'kind' in frame && frame.kind === 'message' && frame.text === RESTARTING,
    );
    expect(restartFrame).toMatchObject({
      kind: 'message',
      severity: 'warn',
      text: RESTARTING,
      data: { restarting: { eventsOn: 'stderr' } },
    });
    expect(result.spawns).toHaveLength(1);
  });

  test('a failed restart whose app directory cannot be watched says so and ends dev instead of crashing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-restart-test-'));
    fs.rmSync(dir, { recursive: true });
    const { cli } = setUp([CONFIG_CHANGED], () => ({ exitCode: 2, signal: null }));

    const result = await run(cli, [], { cwd: dir });

    const warnings = result.events.flatMap((event) =>
      event.kind === 'message' && event.text.startsWith('dev cannot watch') ? [event.text] : [],
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toEndWith('Run dev again.');
    expect(result.exitCode).toBe(2);
  });
});
