/**
 * Turns the row of an unfinished database replacement into the row of one live database.
 *
 * In 0.47.0 and earlier a deploy with another region replaced the database. While that is unfinished the
 * row holds the new generation and, under `old`, each one before it, which the engine deletes at
 * the end. The new generation can be the same database as the old one, found again by its
 * `logicalId`, or a new and empty one, so deleting the old one can delete the app's data. The
 * hosted state belongs to one project, and there nothing Composer declares needs a database
 * replaced, so the old ones always stay.
 */

type Row = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Row => typeof value === 'object' && value !== null;

const isReplacement = (row: Row) => row['status'] === 'replacing' || row['status'] === 'replaced';

const generationsOf = (row: Row): readonly Row[] => [
  row,
  ...(isReplacement(row) && isRecord(row['old']) ? generationsOf(row['old']) : []),
];

const stringIn = (value: unknown, key: string): string | undefined => {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === 'string' ? field : undefined;
};

const databaseIdOf = (row: Row) => stringIn(row['attr'], 'databaseId');

const downstreamOf = (row: Row): readonly unknown[] =>
  Array.isArray(row['downstream']) ? row['downstream'] : [];

export interface UnfinishedReplacement {
  /** The instance id of the row, which a renamed row keeps. */
  readonly instanceId: string;
  /** The live database's id. */
  readonly database: string;
  /** The ids of the other databases the row named, which stay on the platform. */
  readonly olderDatabases: readonly string[];
}

export interface LiveDatabaseRow {
  readonly row: unknown;
  /** Set when the row was rewritten. */
  readonly replacement?: UnfinishedReplacement;
}

/**
 * The live database is the newest generation that has one. Its row becomes `updating`, so the
 * next deploy always writes it back. Any other row stays as it is.
 */
export const liveDatabaseRow = (row: unknown): LiveDatabaseRow => {
  if (!isRecord(row) || row['resourceType'] !== 'Prisma.Database' || !isReplacement(row)) {
    return { row };
  }
  const generations = generationsOf(row);
  const live = generations.find((generation) => databaseIdOf(generation) !== undefined);
  const database = live === undefined ? undefined : databaseIdOf(live);
  const instanceId = stringIn(live, 'instanceId');
  if (live === undefined || database === undefined || instanceId === undefined) return { row };

  const { old: _old, deleteFirst: _deleteFirst, ...rest } = live;
  const settled = {
    ...rest,
    status: 'updated',
    downstream: [...new Set(generations.flatMap(downstreamOf))],
  };
  const older = generations.flatMap((generation) => databaseIdOf(generation) ?? []);
  return {
    row: { ...settled, status: 'updating', old: settled },
    replacement: {
      instanceId,
      database,
      olderDatabases: [...new Set(older)].filter((id) => id !== database),
    },
  };
};
