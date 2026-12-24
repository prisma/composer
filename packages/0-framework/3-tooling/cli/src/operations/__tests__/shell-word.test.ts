import { describe, expect, test } from 'bun:test';
import { shellWord } from '../shell-word.ts';

describe('shellWord', () => {
  test.each(['production', 'shop.catalog:db_100', '/home/me/app/module.ts', '-x'])(
    '%p stays as it is',
    (text) => {
      expect(shellWord(text)).toBe(text);
    },
  );

  test.each([
    'my shop',
    'feature/a,b',
    "pr's",
    '@scope',
    '~/app',
    'größe',
    'C:\\Users\\RUNNER~1\\app\\module.ts',
    'C:\\My Apps\\module.ts',
  ])('%p gets double quotes', (text) => {
    expect(shellWord(text)).toBe(`"${text}"`);
  });

  test.each([
    'x$(calc)',
    'x&calc',
    'x|calc',
    'a<b',
    'a>b',
    'a^b',
    'x"&calc&"',
    'x\u201d&calc&\u201d',
    'pr$team',
    'a`b',
    '%PATH%',
    'fix!',
    'C:\\My Apps\\',
    'two\nlines',
    'two\r\nlines',
    'bell\u0007',
    '',
  ])('%p has no form that every shell reads the same', (text) => {
    expect(shellWord(text)).toBeUndefined();
  });
});
