import * as path from 'node:path';
import { runCommand } from './run-command.ts';

/** What a database's `migrate` command runs with. */
export interface MigrateCommandInput {
  /** The database's address, which a failure names. */
  readonly address: string;
  readonly command: string;
  /** The absolute folder the command runs in. */
  readonly cwd: string;
  readonly connection: {
    readonly DATABASE_URL: string;
    readonly DATABASE_URL_POOLED: string;
  };
}

/** Each connection string, and the password inside it as written and decoded. */
function secretsOf(connection: MigrateCommandInput['connection']): readonly string[] {
  return Object.values(connection).flatMap((url) => {
    const password = URL.canParse(url) ? new URL(url).password : '';
    if (password.length === 0) return [url];
    try {
      return [url, password, decodeURIComponent(password)];
    } catch {
      return [url, password];
    }
  });
}

/**
 * Runs a database's `migrate` command with the shell's environment and the database's connection
 * strings over it, and fails with its output, connection strings and passwords hidden.
 */
export function runMigrateCommand({
  address,
  command,
  cwd,
  connection,
}: MigrateCommandInput): Promise<void> {
  return runCommand(
    command,
    path.resolve(cwd),
    { ...process.env, ...connection },
    `the migrate command of the database "${address}" failed`,
    secretsOf(connection),
  );
}
