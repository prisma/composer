import { describe, expect, test } from 'bun:test';
import { type as newest } from 'arktype-2';
import { type as lowest } from 'arktype-2-lowest';
import { field, secretString } from './arktype.ts';
import { issuesText } from './schema-issues.ts';

const releases = [
  { release: 'the lowest ArkType 2', type: lowest as unknown as typeof newest },
  { release: 'the newest ArkType 2', type: newest },
];

describe.each(releases)('$release in the app, another in Composer', ({ type }) => {
  test('a plain string is never taken for a secret, and never printed', () => {
    for (let i = 0; i < 40; i++) {
      const schema = type({
        mode: field(type(`'a${i}' | 'b'`)),
        name: type('string').narrow((name) => name.length > 0),
        site: 'string.url',
        tags: 'string[]',
        key: secretString(),
      });
      const result = schema['~standard'].validate({
        mode: 'b',
        name: 'n',
        site: 'https://prisma.io',
        tags: ['t'],
        key: 'SENTINEL',
      });
      if (result instanceof Promise) throw new Error('expected a synchronous schema');
      const text = issuesText(result.issues ?? []);
      expect(text).toStartWith('key must be');
      expect(text).not.toContain('SENTINEL');
    }
  });
});
