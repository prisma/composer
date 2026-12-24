import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { isStringKeyedRecord } from './prisma-dev-registry.ts';

/** A database's data in a PostgreSQL version `@prisma/dev` no longer runs, which it moved aside before starting with an empty data directory. */
export interface SetAsideData {
  readonly path: string;
  readonly postgresVersion: string;
}

export function isSetAsideDataArray(value: unknown): value is SetAsideData[] {
  return (
    Array.isArray(value) &&
    value.every(
      (data) =>
        isStringKeyedRecord(data) &&
        typeof data['path'] === 'string' &&
        typeof data['postgresVersion'] === 'string',
    )
  );
}

/** The major version of the PostgreSQL that made a data directory; undefined when `dir` is not one. */
async function postgresVersionOf(dir: string): Promise<string | undefined> {
  const version = await fsp.readFile(path.join(dir, 'PG_VERSION'), 'utf8').catch(() => undefined);
  return version?.trim();
}

/**
 * The data `@prisma/dev` has moved aside for the data directory `dataDir`.
 * It renames the directory by adding a suffix, so these are the Postgres data
 * directories beside it whose names start with its name and a dot. One of the
 * version that `dataDir` has now is a copy someone made: `@prisma/dev` has no
 * reason to move it.
 */
export async function findSetAsideData(dataDir: string): Promise<SetAsideData[]> {
  const currentVersion = await postgresVersionOf(dataDir);
  const parent = path.dirname(dataDir);
  const names = await fsp.readdir(parent).catch(() => []);
  const found = await Promise.all(
    names
      .filter((name) => name.startsWith(`${path.basename(dataDir)}.`))
      .sort()
      .map(async (name) => {
        const dir = path.join(parent, name);
        const postgresVersion = await postgresVersionOf(dir);
        return postgresVersion === undefined || postgresVersion === currentVersion
          ? []
          : [{ path: dir, postgresVersion }];
      }),
  );
  return found.flat();
}
