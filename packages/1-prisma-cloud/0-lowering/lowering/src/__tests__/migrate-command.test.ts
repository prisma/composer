import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runMigrateCommand } from '../migrate-command.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-migrate-'));
  dirs.push(dir);
  return dir;
}

const connection = {
  DATABASE_URL: 'postgres://user:p%40ss-direct@db.example/app',
  DATABASE_URL_POOLED: 'postgres://user:pooled-secret@pool.example/app',
};

const withShell = async (shell: Record<string, string>, run: () => Promise<void>) => {
  Object.assign(process.env, shell);
  try {
    await run();
  } finally {
    for (const name of Object.keys(shell)) delete process.env[name];
  }
};

describe("a database's migrate command", () => {
  test('runs in its folder with the shell environment and the connection strings over it', async () => {
    const cwd = makeDir();

    await withShell({ MIGRATE_TEST_SHELL: 'from-shell', DATABASE_URL: 'postgres://shell' }, () =>
      runMigrateCommand({
        address: 'shop.database',
        command:
          'printf "%s\\n%s\\n%s\\n" "$MIGRATE_TEST_SHELL" "$DATABASE_URL" "$DATABASE_URL_POOLED" > seen.txt',
        cwd,
        connection,
      }),
    );

    expect(fs.readFileSync(path.join(cwd, 'seen.txt'), 'utf8')).toBe(
      `from-shell\n${connection.DATABASE_URL}\n${connection.DATABASE_URL_POOLED}\n`,
    );
  });

  test('a password that cannot be decoded is hidden as written', async () => {
    const failure = runMigrateCommand({
      address: 'shop.database',
      command: 'echo "as 50%off" >&2; exit 1',
      cwd: makeDir(),
      connection: {
        DATABASE_URL: 'postgres://user:50%off@db.example/app',
        DATABASE_URL_POOLED: 'postgres://user:50%off@pool.example/app',
      },
    });

    await expect(failure).rejects.toThrow(/as <hidden>/);
  });

  test('a failing command fails with its output, the connection strings and passwords hidden', async () => {
    const failure = runMigrateCommand({
      address: 'shop.database',
      command:
        'echo "cannot reach $DATABASE_URL or $DATABASE_URL_POOLED as p@ss-direct, p%40ss-direct or pooled-secret" >&2; exit 4',
      cwd: makeDir(),
      connection,
    });

    await expect(failure).rejects.toThrow(
      /migrate command of the database "shop\.database" failed[\s\S]*exited with code 4[\s\S]*cannot reach <hidden> or <hidden> as <hidden>, <hidden> or <hidden>/,
    );
    await expect(failure).rejects.not.toThrow(/p@ss|p%40ss|pooled-secret/);
  });
});

describe('hiding connection strings that share a password', () => {
  test('a pooled password that starts with the direct one is hidden whole, with its URL', async () => {
    const failure = runMigrateCommand({
      address: 'shop.database',
      command: 'echo "cannot reach $DATABASE_URL_POOLED as shared-long" >&2; exit 1',
      cwd: makeDir(),
      connection: {
        DATABASE_URL: 'postgres://user:shared@db.example/app',
        DATABASE_URL_POOLED: 'postgres://user:shared-long@pool.example/app',
      },
    });

    await expect(failure).rejects.toThrow(/cannot reach <hidden> as <hidden>/);
    await expect(failure).rejects.not.toThrow(/shared|-long|pool\.example/);
  });

  test('two connection strings with the same password are both hidden', async () => {
    const failure = runMigrateCommand({
      address: 'shop.database',
      command: 'echo "cannot reach $DATABASE_URL or $DATABASE_URL_POOLED" >&2; exit 1',
      cwd: makeDir(),
      connection: {
        DATABASE_URL: 'postgres://user:same@db.example/app',
        DATABASE_URL_POOLED: 'postgres://user:same@pool.example/app',
      },
    });

    await expect(failure).rejects.toThrow(/cannot reach <hidden> or <hidden>/);
    await expect(failure).rejects.not.toThrow(/same|example/);
  });
});

async function readPid(file: string): Promise<number> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    if (text.length > 0) return Number(text);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${file} was not written`);
}

/** Whether `pid` can still run. A zombie, which has ended but is not reaped yet, cannot. */
function isRunning(pid: number): boolean {
  const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (result.error !== undefined) throw result.error;
  const state = result.stdout.trim();
  if (state.length > 0) return !state.startsWith('Z');
  // `ps -p` exits with 1 and prints nothing when no process has the id.
  if (result.status === 1 && result.stderr.trim() === '') return false;
  throw new Error(`ps could not read process ${pid} (exit ${result.status}): ${result.stderr}`);
}

/** Whether `pid` stops running within `ms`, since the system can take a moment to observe its exit. */
async function stopsRunning(pid: number, ms = 2000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isRunning(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

describe('a cancelled migrate command', () => {
  test.skipIf(process.platform === 'win32')(
    'stops with every process it started, and fails',
    async () => {
      const cwd = makeDir();
      const controller = new AbortController();
      const run = runMigrateCommand({
        address: 'shop.database',
        command: 'sleep 30 & echo $! > child.pid; wait',
        cwd,
        connection,
        signal: controller.signal,
      });
      const child = await readPid(path.join(cwd, 'child.pid'));

      controller.abort();

      await expect(run).rejects.toThrow(/was stopped because the update was cancelled/);
      expect(await stopsRunning(child)).toBe(true);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'is killed when it ignores SIGTERM',
    async () => {
      const cwd = makeDir();
      const controller = new AbortController();
      const run = runMigrateCommand({
        address: 'shop.database',
        command: "trap '' TERM; sleep 30 & echo $! > child.pid; wait",
        cwd,
        connection,
        signal: controller.signal,
      });
      const child = await readPid(path.join(cwd, 'child.pid'));

      controller.abort();

      await expect(run).rejects.toThrow(/was stopped because the update was cancelled/);
      expect(await stopsRunning(child)).toBe(true);
    },
    10_000,
  );

  test('does not start when the update was already cancelled', async () => {
    const cwd = makeDir();

    const run = runMigrateCommand({
      address: 'shop.database',
      command: 'touch started',
      cwd,
      connection,
      signal: AbortSignal.abort(),
    });

    await expect(run).rejects.toThrow(/was stopped because the update was cancelled/);
    expect(fs.existsSync(path.join(cwd, 'started'))).toBe(false);
  });
});

describe('a migrate command whose update is never cancelled', () => {
  test('succeeds when it exits with code 0', async () => {
    const cwd = makeDir();

    await runMigrateCommand({
      address: 'shop.database',
      command: 'touch started',
      cwd,
      connection,
      signal: new AbortController().signal,
    });

    expect(fs.existsSync(path.join(cwd, 'started'))).toBe(true);
  });

  test('fails with its output when it exits with another code', async () => {
    const run = runMigrateCommand({
      address: 'shop.database',
      command: 'echo "no such table" >&2; exit 3',
      cwd: makeDir(),
      connection,
      signal: new AbortController().signal,
    });

    await expect(run).rejects.toThrow(/exited with code 3[\s\S]*no such table/);
  });
});
