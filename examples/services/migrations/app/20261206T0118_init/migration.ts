#!/usr/bin/env -S bun
import type { Contract as End } from '../../snapshots/28ca94691f06d48f4e04729a8d9e53fe0ff91d77aaa6882398385d0cdf8459bc/contract';
import endContract from '../../snapshots/28ca94691f06d48f4e04729a8d9e53fe0ff91d77aaa6882398385d0cdf8459bc/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createTable({
        schema: 'public',
        table: 'visits',
        columns: [
          col('at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
