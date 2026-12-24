import { describe, expect, test } from 'bun:test';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { ArkErrors, type as arkType2, Type } from 'arktype';
import type * as helpers from '../arktype.ts';
import { isPlainPointer, POINTER } from '../pointer.ts';
import { issuesText } from '../schema-issues.ts';
import { isSecretString, SecretBox } from '../secret.ts';

const plain = Object.freeze({ [POINTER]: 'plain' as const });
const secret = Object.freeze({ [POINTER]: 'secret' as const });

interface Copies {
  /** The ArkType an app writes its schemas with; a cast stands in for ArkType 3's own type. */
  readonly type: typeof arkType2;
  readonly helpers: typeof helpers;
  readonly major: 2 | 3;
}

/** What `field()` and `secretString()` do with every ArkType, whatever its messages say. */
export function describeHelpers({ type, helpers: { field, secretString }, major }: Copies): void {
  const accepted = <T>(out: T): Exclude<T, ArkErrors> => {
    if (out instanceof type.errors) throw new Error(out.summary);
    return out as Exclude<T, ArkErrors>;
  };

  /** What Composer prints when `schema` refuses `value`. */
  const printed = (schema: StandardSchemaV1, value: unknown): string => {
    const result = schema['~standard'].validate(value);
    if (result instanceof Promise) throw new Error('expected a synchronous schema');
    return issuesText(result.issues ?? []);
  };

  const inners = {
    string: () => type('string'),
    url: () => type('string.url'),
    integer: () => type('string.integer.parse'),
    mode: () => type("'resend' | 'smtp' | 'none'"),
    number: () => type('number'),
  };
  const allInners = Object.values(inners) as (() => Type<unknown>)[];

  describe('secretString', () => {
    const schema = type({ signingKey: secretString() });

    test('accepts a secret box, and the validated field is a box that exposes its value', () => {
      const out = accepted(schema({ signingKey: new SecretBox('sk_live_abc') }));
      const { signingKey } = out;
      if (!isSecretString(signingKey)) throw new Error('expected a SecretString box');
      expect(signingKey.expose()).toBe('sk_live_abc');
    });

    test('rejects a plain string — a credential cannot arrive unboxed', () => {
      const out = schema({ signingKey: 'sk_live_abc' });
      expect(out).toBeInstanceOf(type.errors);
      expect(String(out)).toContain('signingKey must be a SecretString box');
    });

    test("the refusal names the value's kind, never the value", () => {
      const out = schema({ signingKey: 'sk_live_SENTINEL' });
      expect(String(out)).toBe(
        'signingKey must be a SecretString box — bind this field to a secret (was a string)',
      );
    });

    test('a missing secret is named as one', () => {
      expect(printed(schema, {})).toBe(
        `signingKey${major === 2 ? '' : ':'} must be a SecretString box — bind this field to a secret (was missing)`,
      );
    });

    test('rejects an unbranded look-alike', () => {
      const lookalike = { expose: () => 'sk_live_abc', toString: () => '[REDACTED]' };
      expect(schema({ signingKey: lookalike })).toBeInstanceOf(type.errors);
    });

    test('accepts a secret pointer', () => {
      const out = accepted(schema({ signingKey: secret }));
      expect<unknown>(out.signingKey).toBe(secret);
    });

    test('refuses a plain pointer, saying it is not a secret', () => {
      expect(String(schema({ signingKey: plain }))).toBe(
        'signingKey must be a SecretString box — bind this field to a secret (was a value known only at boot that is not a secret)',
      );
    });
  });

  describe('field', () => {
    test('a wrapped field accepts a plain pointer and returns it as itself', () => {
      const out = accepted(type({ from: field(type('string')) })({ from: plain }));
      expect<unknown>(out.from).toBe(plain);
    });

    test('a wrapped field passes text through the inner schema, transforms included', () => {
      expect(type({ port: field(type('string.integer.parse')) })({ port: '4' })).toEqual({
        port: 4,
      });
    });

    test("a value of the wrong type gets the plain field's error", () => {
      for (const inner of allInners) {
        for (const value of [3, true, { a: 1 }, new SecretBox('x'), secret]) {
          expect(printed(type({ u: field(inner()) }), { u: value })).toEqual(
            printed(type({ u: inner() }), { u: value }),
          );
        }
      }
    });

    test("a value the inner schema refuses gets the plain field's error", () => {
      const cases = [
        [inners.url, 'no'],
        [inners.integer, 'no'],
        [inners.mode, 'smpt'],
      ] as [() => Type<unknown>, string][];
      for (const [inner, value] of cases) {
        expect(printed(type({ u: field(inner()) }), { u: value })).toEqual(
          printed(type({ u: inner() }), { u: value }),
        );
      }
      expect(printed(type({ u: field(inners.url()) }), { u: 'no' })).toBe(
        major === 2 ? 'u must be a URL string (was "no")' : 'u: must be a URL string',
      );
    });

    test('a wrong type names the inner type, not a Composer class', () => {
      expect(printed(type({ from: field(type('string')) }), { from: 3 })).toBe(
        major === 2 ? 'from must be a string (was a number)' : 'from: must be a string',
      );
    });

    test('a missing key names both branches, and no Composer class', () => {
      expect(printed(type({ from: field(type('string')) }), {})).toBe(
        major === 2
          ? 'from must be a string or an object (was missing)'
          : 'from: must be a string or an object (was missing)',
      );
      for (const inner of allInners) {
        const found = printed(type({ u: field(inner()) }), {});
        expect(found).toContain('(was missing)');
        for (const word of ['Pointer', 'Source', 'instance of']) {
          expect(found).not.toContain(word);
        }
      }
    });

    test('a transforming leaf can be wrapped', () => {
      expect(() => field(type('string.integer.parse'))).not.toThrow();
      expect(() => field(type('string.trim'))).not.toThrow();
    });

    test('a default goes outside the wrapper', () => {
      expect(type({ from: field(type('string')).default('d') })({})).toEqual({ from: 'd' });
    });

    test('an optional key can be left out', () => {
      expect(type({ 'from?': field(type('string')) })({})).toEqual({});
    });

    test('a pointer keeps its kind beside a transform, though ArkType 2 copies it', () => {
      const out = accepted(
        type({ from: field(type('string')), n: 'string.integer.parse' })({
          from: plain,
          n: '1',
        }),
      );
      expect(Object.is(out.from, plain)).toBe(major === 3);
      expect(isPlainPointer(out.from)).toBe(true);
    });

    test('an object schema with a transform inside cannot be wrapped', () => {
      expect(() => field(type({ port: 'string.integer.parse' }))).toThrow(
        'An unordered union of a type including a morph and a type with overlapping input is indeterminate',
      );
    });

    test('a wrapped object schema reports where inside it the error is', () => {
      const inner = () => type({ a: 'string', 'b?': { c: 'number' }, 'l?': 'number[]' });
      expect(printed(type({ u: field(inner()) }), { u: { a: 1 } })).toBe(
        major === 2 ? 'u.a must be a string (was a number)' : 'u.a: must be a string',
      );
      expect(
        printed(type({ x: { u: field(inner()) } }), { x: { u: { a: 'y', l: [1, 'z'] } } }),
      ).toBe(
        major === 2 ? 'x.u.l[1] must be a number (was a string)' : 'x.u.l[1]: must be a number',
      );
      expect(printed(type({ u: field(inner()) }), { u: { a: 1, b: { c: 'x' } } })).toBe(
        major === 2
          ? 'u.a must be a string (was a number); u.b.c must be a number (was a string)'
          : 'u.a: must be a string; u.b.c: must be a number',
      );
      for (const value of [{ u: { a: 1 } }, { u: 3 }, {}]) {
        expect(printed(type({ u: field(inner()) }), value)).toEqual(
          printed(type({ u: inner() }), value),
        );
      }
    });
  });
}
