import { describe, expect, test } from 'bun:test';
import { migrationFailure } from '../orm-migrate.ts';

class OrmError extends Error {
  readonly code: string;
  readonly why: string;
  readonly nextActions: readonly {
    readonly kind: string;
    readonly label: string;
    readonly command?: string;
  }[];
  constructor(code: string, summary: string, why: string, cause?: unknown) {
    super(summary, cause === undefined ? undefined : { cause });
    this.name = 'CliStructuredError';
    this.code = code;
    this.why = why;
    this.nextActions = [
      { kind: 'run-command', label: 'Run {bin} db sign', command: '{bin} db sign' },
    ];
  }
}

describe('migrationFailure', () => {
  test("names the database and the command Composer ran, caused by the ORM's error", () => {
    const orm = new OrmError('MIGRATION.X', 'Summary', 'Why.');

    const failure = migrationFailure('shop.db', 'production', orm);

    expect(failure.message).toBe(
      'shop.db: Composer ran prisma db migrate --to production on this database.',
    );
    expect(failure.name).toBe('Error');
    expect(failure.cause).toMatchObject({ code: 'MIGRATION.X', why: 'Why.' });
  });

  test('writes prisma for {bin} in every structured error of the cause chain, past a plain wrapper', () => {
    const innermost = new OrmError('DRIVER.Y', 'run `{bin} db verify`', 'see `{bin} db verify`');
    const wrapper = new Error('a plain wrapper keeps {bin} as it is', { cause: innermost });
    const outer = new OrmError('MIGRATION.X', 'run `{bin} db migrate`', 'why {bin}', wrapper);

    const chain = migrationFailure('shop.db', '@contract', outer).cause as OrmError;
    const copiedWrapper = chain.cause as Error;
    const copiedInnermost = copiedWrapper.cause as OrmError;

    expect(chain.message).toBe('run `prisma db migrate`');
    expect(chain.nextActions).toEqual([
      { kind: 'run-command', label: 'Run prisma db sign', command: 'prisma db sign' },
    ]);
    expect(copiedWrapper.message).toBe('a plain wrapper keeps {bin} as it is');
    expect(copiedInnermost.code).toBe('DRIVER.Y');
    expect(copiedInnermost.message).toBe('run `prisma db verify`');
    expect(copiedInnermost.why).toBe('see `prisma db verify`');
    expect(copiedInnermost.nextActions[0]?.command).toBe('prisma db sign');
  });

  test('an error the ORM did not structure stays on the line', () => {
    const failure = migrationFailure('shop.db', '@contract', new Error('socket hang up'));

    expect(failure.message).toBe(
      'shop.db: Composer ran prisma db migrate --to @contract on this database.\nsocket hang up',
    );
  });
});
