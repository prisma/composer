#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/0d5d4382cb0ae4ee381565588063dfef89ac7fd83709671e0c483881fbd0c573/contract';
import endContract from '../../snapshots/0d5d4382cb0ae4ee381565588063dfef89ac7fd83709671e0c483881fbd0c573/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createTable({
        schema: 'public',
        table: 'Widget',
        columns: [
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('label', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
