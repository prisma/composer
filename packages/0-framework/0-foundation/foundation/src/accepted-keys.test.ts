import { describe, expect, test } from 'bun:test';
import { checkAcceptedKey } from './accepted-keys.ts';

describe('checkAcceptedKey()', () => {
  test.each([
    ['a member of the set', 'key-b', '["key-a","key-b"]', 'accepted'],
    ['a key outside the set', 'key-c', '["key-a","key-b"]', 'refused'],
    ['no key', '', '["key-a"]', 'refused'],
    ['an empty set', 'key-a', '[]', 'refused'],
    ['an unreadable set', 'key-a', 'not-json{', 'refused'],
    ['a set of the wrong shape', 'key-a', '{"key-a":true}', 'refused'],
    ['an empty variable', 'key-a', '', 'unprovisioned'],
    ['no variable', 'key-a', undefined, 'unprovisioned'],
  ] as const)('%s', (_, presented, stored, answer) => {
    expect(checkAcceptedKey(presented, stored)).toBe(answer);
  });
});
