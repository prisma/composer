import { afterEach, describe, expect, test } from 'bun:test';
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

  test("leaves the shell's DATABASE_URL_POOLED out when the platform gives no pooled string", async () => {
    const cwd = makeDir();

    await withShell({ DATABASE_URL_POOLED: 'postgres://another-database' }, () =>
      runMigrateCommand({
        address: 'shop.database',
        command: 'printf "%s" "${DATABASE_URL_POOLED-unset}" > seen.txt',
        cwd,
        connection: { DATABASE_URL: connection.DATABASE_URL },
      }),
    );

    expect(fs.readFileSync(path.join(cwd, 'seen.txt'), 'utf8')).toBe('unset');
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
