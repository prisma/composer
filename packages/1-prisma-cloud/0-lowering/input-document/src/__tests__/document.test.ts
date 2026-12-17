import { describe, expect, test } from 'bun:test';
import {
  collectPlatformMarkers,
  describeDocument,
  escapeKey,
  generatedMarker,
  platformMarker,
  readDocument,
  unescapeKey,
  type VariableJsonSchema,
  withUnsetVariables,
} from '../exports/index.ts';

const boxed = (text: string) => ({ boxed: text });

const read = (document: unknown, env: Record<string, string>) =>
  readDocument(document, { variable: (name) => env[name], secret: boxed });

describe('platformMarker', () => {
  test('carries secret: true only for a secret', () => {
    expect(platformMarker('X', true)).toEqual({ $platform: { name: 'X', secret: true } });
    expect(platformMarker('X', false)).toEqual({ $platform: { name: 'X' } });
  });

  test('carries the schema of a plain variable that has one', () => {
    expect(platformMarker('SMTP_PORT', false, { type: 'number' })).toEqual({
      $platform: { name: 'SMTP_PORT', schema: { type: 'number' } },
    });
  });
});

describe('the key escape', () => {
  test('a user key spelled like a marker gains one "$" and loses it on read', () => {
    for (const key of ['$platform', '$$platform', '$generated']) {
      expect(escapeKey(key)).toBe(`$${key}`);
      expect(unescapeKey(escapeKey(key))).toBe(key);
    }
    expect(escapeKey('$secret')).toBe('$secret');
    expect(escapeKey('platform')).toBe('platform');
    expect(escapeKey('$platforms')).toBe('$platforms');
    expect(unescapeKey('$platform')).toBe('$platform');
  });
});

describe('collectPlatformMarkers', () => {
  test('finds every marker at any depth, with its path, secret flag and array position', () => {
    const document = {
      apiKey: platformMarker('API_KEY', true),
      nested: { $$platform: { from: platformMarker('FROM', false) } },
      list: [platformMarker('LISTED', true)],
      token: generatedMarker('COMPOSER_WEB_TOKEN_GENERATED', true),
    };
    expect(collectPlatformMarkers(document)).toEqual([
      { name: 'API_KEY', path: 'apiKey', secret: true, inArray: false },
      { name: 'FROM', path: 'nested.$platform.from', secret: false, inArray: false },
      { name: 'LISTED', path: 'list.0', secret: true, inArray: true },
    ]);
  });

  test('a malformed marker is refused, naming its path', () => {
    expect(() => collectPlatformMarkers({ a: { $platform: 'X' } })).toThrow(
      'the input document holds a malformed $platform marker at "a"',
    );
  });

  test('a marker with a schema is collected as a plain variable', () => {
    expect(
      collectPlatformMarkers({ port: platformMarker('SMTP_PORT', false, { type: 'number' }) }),
    ).toEqual([{ name: 'SMTP_PORT', path: 'port', secret: false, inArray: false }]);
  });

  test('a marker with both secret and schema, or with a mixed schema, is refused as malformed', () => {
    const malformed = [
      { $platform: { name: 'X', secret: true, schema: { type: 'number' } } },
      { $platform: { name: 'X', schema: { anyOf: [{ type: 'string' }, { type: 'number' }] } } },
      { $platform: { name: 'X', schema: {} } },
      { $platform: { name: 'X', schema: true } },
      { $platform: { name: 'X', schema: 'number' } },
    ];
    for (const marker of malformed) {
      const message = 'the input document holds a malformed $platform marker at "port"';
      expect(() => collectPlatformMarkers({ port: marker })).toThrow(message);
      expect(() => read({ port: marker }, { X: '1' })).toThrow(message);
    }
  });
});

describe('readDocument', () => {
  test('a variable with text takes the text, and a secret is boxed', () => {
    const document = { from: platformMarker('FROM', false), key: platformMarker('KEY', true) };
    expect(read(document, { FROM: 'shop@example.com', KEY: 'abc' })).toEqual({
      value: { from: 'shop@example.com', key: { boxed: 'abc' } },
      unset: [],
    });
  });

  test('an unset or empty variable leaves its key out, and is named once in unset', () => {
    const document = {
      a: platformMarker('MISSING', true),
      nested: { b: platformMarker('MISSING', true), c: platformMarker('EMPTY', false) },
    };
    expect(read(document, { EMPTY: '' })).toEqual({
      value: { nested: {} },
      unset: ['MISSING', 'EMPTY'],
    });
  });

  test('an unset variable in an array position fails, naming the variable and the path', () => {
    expect(() => read({ list: ['a', platformMarker('LISTED', true)] }, {})).toThrow(
      'The input field "list.1" reads the platform variable "LISTED", which has no value. An array position cannot be left out: set "LISTED" with prisma project variable add.',
    );
  });

  test('a generated marker is boxed only when redacted, and fails when unset', () => {
    const document = {
      secret: generatedMarker('G_SECRET', true),
      plain: generatedMarker('G_PLAIN', false),
    };
    expect(read(document, { G_SECRET: 's', G_PLAIN: 'p' }).value).toEqual({
      secret: { boxed: 's' },
      plain: 'p',
    });
    expect(() => read(document, { G_PLAIN: 'p' })).toThrow(
      'The variable "G_SECRET" on the platform, which the deploy writes, has no value. Deploy again.',
    );
  });

  test('escaped user keys are unescaped', () => {
    expect(read({ $$platform: 'data', $$$generated: 1 }, {}).value).toEqual({
      $platform: 'data',
      $$generated: 1,
    });
  });

  test('a __proto__ key stays an own property and does not set the prototype', () => {
    const document = JSON.parse('{"__proto__":{"polluted":true},"nested":{"__proto__":"x"}}');
    const value = read(document, {}).value;
    if (typeof value !== 'object' || value === null) throw new Error('expected an object');
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value)).toEqual(['__proto__', 'nested']);
    expect(Object.getOwnPropertyDescriptor(value, '__proto__')?.value).toEqual({ polluted: true });
    expect(Object.getOwnPropertyDescriptor(Reflect.get(value, 'nested'), '__proto__')?.value).toBe(
      'x',
    );
  });
});

describe('withUnsetVariables', () => {
  test('ends the message with the unset names, when there are any', () => {
    expect(withUnsetVariables('apiKey must be a string', [])).toBe('apiKey must be a string');
    expect(withUnsetVariables('apiKey must be a string', ['A', 'B'])).toBe(
      'apiKey must be a string (platform variables with no value: A, B)',
    );
  });
});

describe('describeDocument', () => {
  test('shows each marker as its kind and name, never its JSON', () => {
    expect(
      describeDocument({
        greeting: 'hello',
        key: platformMarker('STRIPE_SECRET_KEY', true),
        list: [1, generatedMarker('COMPOSER_WEB_TOKEN_GENERATED', true)],
      }),
    ).toBe(
      '{"greeting":"hello","key":$platform STRIPE_SECRET_KEY,"list":[1,$generated COMPOSER_WEB_TOKEN_GENERATED]}',
    );
  });

  test('shows the word for a plain variable schema in brackets', () => {
    const shown = (schema: VariableJsonSchema) =>
      describeDocument(platformMarker('SMTP_PORT', false, schema));
    expect(shown({ type: 'number' })).toBe('$platform SMTP_PORT (number)');
    expect(shown({ type: 'string', format: 'email' })).toBe('$platform SMTP_PORT (string)');
    expect(shown({ type: ['number', 'null'] })).toBe('$platform SMTP_PORT (number | null)');
    expect(shown({ enum: ['a', 'b'] })).toBe('$platform SMTP_PORT (text)');
    expect(shown({ anyOf: [{ type: 'number' }, { type: 'null' }] })).toBe(
      '$platform SMTP_PORT (json)',
    );
    expect(shown({ $ref: '#/$defs/d0', $defs: { d0: { type: 'object' } } })).toBe(
      '$platform SMTP_PORT (json)',
    );
    expect(describeDocument(platformMarker('SMTP_PORT', false))).toBe('$platform SMTP_PORT');
  });
});
