import { describe, expect, test } from 'bun:test';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { type as type2 } from 'arktype';
import { type as type3 } from 'arktype-3';
import { z } from 'zod';
import { issuePath, issuesText } from './schema-issues.ts';

function issues(schema: StandardSchemaV1, value: unknown): readonly StandardSchemaV1.Issue[] {
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) throw new Error('expected a synchronous schema');
  if (result.issues === undefined) throw new Error('expected the schema to refuse the value');
  return result.issues;
}

const printed = (schema: StandardSchemaV1, value: unknown) => issuesText(issues(schema, value));

describe('issuesText', () => {
  const refused = { smtp: { hosts: ['a', 1] }, 'x-name': 2 };

  test('ArkType 2 names the field itself, so its text is kept', () => {
    const schema = type2({ smtp: { hosts: 'string[]' }, 'x-name': 'string' });
    expect(printed(schema, refused)).toBe(
      'smtp.hosts[1] must be a string (was a number); value at ["x-name"] must be a string (was a number)',
    );
    expect(printed(type2('string[]'), [1])).toBe('value at [0] must be a string (was a number)');
    expect(printed(type2('string'), 1)).toBe('must be a string (was a number)');
  });

  test('ArkType 3 leaves the field out of its message, so it is put in front', () => {
    const schema = type3({ smtp: { hosts: 'string[]' }, 'x-name': 'string' });
    expect(printed(schema, refused)).toBe(
      'smtp.hosts[1]: must be a string; ["x-name"]: must be a string',
    );
    expect(printed(type3('string[]'), [1])).toBe('[0]: must be a string');
    expect(printed(type3('string'), 1)).toBe('must be a string');
  });

  test('Zod leaves the field out of its message, so it is put in front', () => {
    const schema = z.object({
      smtp: z.object({ hosts: z.array(z.string()) }),
      'x-name': z.string(),
    });
    expect(printed(schema, refused)).toBe(
      'smtp.hosts[1]: Invalid input: expected string, received number; ' +
        '["x-name"]: Invalid input: expected string, received number',
    );
    expect(printed(z.string(), 1)).toBe('Invalid input: expected string, received number');
  });

  test('a path may hold segment objects, and may be left out', () => {
    expect(issuesText([{ message: 'is required', path: [{ key: 'a' }, 0] }])).toBe(
      'a[0]: is required',
    );
    expect(issuesText([{ message: 'is required' }])).toBe('is required');
  });

  test('an ArkType 2 union of objects reports a field inside the one its path names', () => {
    const schema = type2({ smtp: type2({ host: 'string' }).or({ 'x-port': 'number' }) });
    const text = printed(schema, { smtp: { host: 1, 'x-port': 'a' } });
    expect(text).toStartWith('smtp.host must be a string');
    expect(issuesText([{ message: 'smtp["x-port"] must be a number', path: ['smtp'] }])).toBe(
      'smtp["x-port"] must be a number',
    );
  });

  test("a message that begins with the field's name by chance does not name the field", () => {
    expect(printed(z.object({ Invalid: z.string() }), { Invalid: 1 })).toBe(
      'Invalid: Invalid input: expected string, received number',
    );
  });

  test('an ArkType 2 value that breaks two rules is named once', () => {
    const schema = type2({ n: 'number > 5 & number % 2' });
    expect(printed(schema, { n: 3 })).toBe('n (3) must be...\n  ◦ even\n  ◦ more than 5');
  });

  test('a field named "must" is still named', () => {
    expect(printed(type3({ must: 'string' }), { must: 1 })).toBe('must: must be a string');
  });

  test('a message that begins with a longer word than the field does not name it', () => {
    expect(issuesText([{ message: 'fromage is not allowed', path: ['from'] }])).toBe(
      'from: fromage is not allowed',
    );
  });
});

test('issuePath of an ArkType 2 issue about the whole value is empty', () => {
  expect(issues(type2('string'), 1).map(issuePath)).toEqual([[]]);
});
