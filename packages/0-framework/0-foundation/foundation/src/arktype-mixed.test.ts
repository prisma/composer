import { describe, expect, expectTypeOf, test } from 'bun:test';
import { type as type2 } from 'arktype';
import { type as type3 } from 'arktype-3';
import { field, secretString } from './arktype.ts';
import { POINTER, type Pointer } from './pointer.ts';
import { issuesText } from './schema-issues.ts';
import { SecretBox, type SecretString } from './secret.ts';

const plain = Object.freeze({ [POINTER]: 'plain' as const });

describe('an app on ArkType 3 whose Composer sees ArkType 2', () => {
  const schema = type3({
    from: field(type3('string')),
    port: field(type3('string.integer.parse')),
    region: field(type3("'eu' | 'us'")).default('eu'),
    key: secretString(),
  });

  test("one schema holds field(), secretString() and the app's own types", () => {
    const key = new SecretBox('sk_live_abc');
    const out = schema({ from: plain, port: '4', key });
    if (out instanceof type3.errors) throw new Error(out.summary);
    expect<unknown>(out).toEqual({ from: plain, port: 4, region: 'eu', key });
    expect<unknown>(out.key).toBe(key);
  });

  test('a refused field is named', () => {
    const result = schema['~standard'].validate({ from: 3, port: 'x', key: new SecretBox('k') });
    if (result instanceof Promise) throw new Error('expected a synchronous schema');
    expect(issuesText(result.issues ?? [])).toBe(
      'from: must be a string; port: must be a well-formed integer string',
    );
  });

  test('the types are those of the wrapped schemas', () => {
    expectTypeOf<(typeof schema.inferIn)['port']>().toEqualTypeOf<string | Pointer<string>>();
    expectTypeOf<(typeof schema.infer)['port']>().toEqualTypeOf<number | Pointer<string>>();
    expectTypeOf<(typeof schema.infer)['key']>().toEqualTypeOf<
      SecretString | Pointer<SecretString>
    >();
  });
});

test('field() returns a type of the ArkType its schema came from', () => {
  expect(type2({ from: field(type2('string')) })({ from: 'a' })).toEqual({ from: 'a' });
  expect(type3({ from: field(type3('string')) })({ from: 'a' })).toEqual({ from: 'a' });
});
