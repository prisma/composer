import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { isWithin } from './bundle-paths.ts';

/** The files a production server reads. A name set in several has the value of the first. */
const SERVER_ENV_FILES = ['.env.production.local', '.env.local', '.env.production', '.env'];

/** The names the `dotenv` parser accepts. `parseEnv` also returns text before a `=` that is no name, such as a URL. */
const VARIABLE_NAME = /^[\w.-]+$/;

/** The end of base64 text. On a later line of an unquoted value, `parseEnv` returns the text before it as a name. */
const BASE64_PADDING = '=';

export interface EnvFileVariable {
  readonly name: string;
  /** The name of the file that sets it, such as `.env`. */
  readonly file: string;
}

/** Whether an entry with this name is left out of every bundle: `.env`, or a name that starts with `.env.`. */
export function isEnvFileName(name: string): boolean {
  return name === '.env' || name.startsWith('.env.');
}

async function readFileInBundle(bundleDir: string, file: string): Promise<string | undefined> {
  if (!fs.existsSync(file)) return undefined;
  const target = await fs.promises.realpath(file);
  if (!isWithin(await fs.promises.realpath(bundleDir), target)) return undefined;
  if (!(await fs.promises.stat(target)).isFile()) return undefined;
  return fs.promises.readFile(target, 'utf8');
}

async function serverVariables(
  bundleDir: string,
  serverDir: string,
): Promise<readonly EnvFileVariable[]> {
  const found = new Map<string, { readonly file: string; readonly hasValue: boolean }>();
  for (const file of SERVER_ENV_FILES) {
    const text = await readFileInBundle(bundleDir, path.join(serverDir, file));
    if (text === undefined) continue;
    for (const [name, value = ''] of Object.entries(parseEnv(text))) {
      if (!VARIABLE_NAME.test(name) || found.has(name)) continue;
      found.set(name, { file, hasValue: value !== '' && value !== BASE64_PADDING });
    }
  }
  return [...found].flatMap(([name, { file, hasValue }]) => (hasValue ? [{ name, file }] : []));
}

async function removeEnvFiles(directory: string): Promise<void> {
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (isEnvFileName(entry.name)) await fs.promises.rm(full, { recursive: true, force: true });
    else if (entry.isDirectory()) await removeEnvFiles(full);
  }
}

/**
 * Removes every env file from the assembled bundle, at any depth. Returns the
 * variables that the ones in `serverDir` set and a production server would
 * have read: names only, never a value.
 */
export async function leaveOutEnvFiles(
  bundleDir: string,
  serverDir: string,
): Promise<readonly EnvFileVariable[]> {
  const variables = await serverVariables(bundleDir, serverDir);
  await removeEnvFiles(bundleDir);
  return variables;
}
