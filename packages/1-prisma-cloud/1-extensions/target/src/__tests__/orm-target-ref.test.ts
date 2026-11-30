/** What a `postgres()` node's `targetRef` accepts, checked when the node is declared. */
import { describe, expect, test } from 'bun:test';
import { resolve } from '@internal/core';
import { validateRefName } from '@prisma/orm-toolchain/migration-tools/refs';
import { dataContract, postgres } from '../orm-postgres.ts';
import { targetRefProblem } from '../orm-target-ref.ts';
import widgetContractJson from './fixtures/widget-contract/emitted/contract.json' with {
  type: 'json',
};

const declare = (targetRef: unknown) =>
  postgres({
    name: 'db',
    contract: dataContract(widgetContractJson),
    config: './prisma.config.ts',
    targetRef: targetRef as string,
  });

describe('targetRef', () => {
  test('accepts a ref name and @contract, and keeps it in the props Load resolves', () => {
    for (const targetRef of ['production', 'preview-42', 'team/staging', '@contract']) {
      expect(declare(targetRef).props).toEqual({ targetRef });
    }
  });

  test('is refused at declaration when it is @empty, @db, a hash, a migration directory or not a string', () => {
    for (const targetRef of [
      '@empty',
      '@db',
      'a'.repeat(64),
      '20260712T0001_init',
      'Production',
      '',
      undefined,
    ]) {
      expect(() => declare(targetRef)).toThrow('postgres("db"): targetRef');
    }
  });

  test('the refusal says what is accepted, and why @empty never is', () => {
    expect(() => declare('@empty')).toThrow(
      'It takes the name of a ref in migrations/app/refs/, or "@contract" for the contract this commit emits.',
    );
    expect(targetRefProblem('@empty')).toContain('A deploy never migrates to "@empty"');
  });

  test('a value resolved at deploy is accepted at declaration and checked once resolved', () => {
    const value = resolve([], () => '@empty');

    expect(declare(value).props['targetRef']).toBe(value);
    expect(targetRefProblem('@empty')).toBeDefined();
  });

  test("agrees with the ORM's own ref-name grammar on every name that is not reserved or a hash", () => {
    const names = [
      'production',
      'preview-42',
      'team/staging',
      'a',
      '0',
      'a-b-c/d-e',
      'Production',
      'pre_view',
      'preview-',
      '-preview',
      'team//staging',
      'team/',
      '/team',
      '..',
      'a..b',
      '.hidden',
      'with space',
      'ünicode',
      '20260712T0001_init',
      '',
    ];

    expect(names.map((name) => [name, targetRefProblem(name) === undefined])).toEqual(
      names.map((name) => [name, validateRefName(name)]),
    );
  });
});
