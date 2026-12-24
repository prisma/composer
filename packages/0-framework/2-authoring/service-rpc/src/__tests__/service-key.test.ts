import { afterEach, describe, expect, test } from 'bun:test';
import { checkServiceKey, RPC_ACCEPTED_KEYS_ENV } from '../service-key.ts';

describe('checkServiceKey()', () => {
  afterEach(() => {
    delete process.env[RPC_ACCEPTED_KEYS_ENV];
  });

  test.each([
    ['a member of the set', '["key-a","key-b"]', 'key-b', 'accepted'],
    ['a key outside the set', '["key-a","key-b"]', 'key-c', 'refused'],
    ['no key', '["key-a"]', '', 'refused'],
    ['an empty set', '[]', 'key-a', 'refused'],
    ['an unreadable set', 'not-json{', 'key-a', 'refused'],
    ['a set of the wrong shape', '{"key-a":true}', 'key-a', 'refused'],
    ['an empty variable', '', 'key-a', 'unprovisioned'],
  ] as const)('%s', (_, provisioned, presented, answer) => {
    process.env[RPC_ACCEPTED_KEYS_ENV] = provisioned;
    expect(checkServiceKey(presented)).toBe(answer);
  });

  test('no variable', () => {
    delete process.env[RPC_ACCEPTED_KEYS_ENV];
    expect(checkServiceKey('key-a')).toBe('unprovisioned');
  });
});
