import { describe, expect, test } from 'bun:test';
import { shellWord } from '../shell-word.ts';

describe('shellWord', () => {
  test.each([
    ['shop.catalog:db_100', 'shop.catalog:db_100'],
    ['/home/me/app/module.ts', '/home/me/app/module.ts'],
    ['feature/a&b', "'feature/a&b'"],
    ["pr's", "'pr'\\''s'"],
    ['~/app', "'~/app'"],
    ['', "''"],
  ])('for a POSIX shell, %p becomes %p', (text, word) => {
    expect(shellWord(text, 'linux')).toBe(word);
  });

  test.each([
    ['shop.catalog:db_100', 'shop.catalog:db_100'],
    ['C:\\Users\\RUNNER~1\\app\\module.ts', 'C:\\Users\\RUNNER~1\\app\\module.ts'],
    ['C:\\My Apps\\shop\\module.ts', '"C:\\My Apps\\shop\\module.ts"'],
    ['C:\\My Apps\\', '"C:\\My Apps\\\\"'],
    ['feature/a&b', '"feature/a&b"'],
    ["pr's", '"pr\'s"'],
    ['a,b', '"a,b"'],
    ['say "hi"', '"say \\"hi\\""'],
    ['', '""'],
  ])('for Windows, %p becomes %p', (text, word) => {
    expect(shellWord(text, 'win32')).toBe(word);
  });
});
