import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './run-command.ts';

/** The folder a `migrate` command runs in: `dir` against its authoring module, or against prisma.config.ts for a template database, which has none (ADR-0004). */
export function migrateCommandFolder(
  address: string,
  props: Readonly<Record<string, unknown>>,
  configDirectory: string | undefined,
): string {
  const { dir, module } = props;
  if (
    (dir !== undefined && typeof dir !== 'string') ||
    (module !== undefined && typeof module !== 'string')
  ) {
    throw new Error(`${address}: its migrate folder and module must be text after Load.`);
  }
  if (module !== undefined) return path.resolve(path.dirname(fileURLToPath(module)), dir ?? '.');
  if (configDirectory === undefined) {
    throw new Error(
      `${address}: its migrate command runs in a folder relative to prisma.config.ts, but this deploy was not given the folder of prisma.config.ts.`,
    );
  }
  return path.resolve(configDirectory, dir ?? '.');
}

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
  /** Stops the command and every process it started when it aborts. */
  readonly signal?: AbortSignal;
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
  signal,
}: MigrateCommandInput): Promise<void> {
  return runCommand(
    command,
    path.resolve(cwd),
    { ...process.env, ...connection },
    `the migrate command of the database "${address}" failed`,
    secretsOf(connection),
    signal,
  );
}
