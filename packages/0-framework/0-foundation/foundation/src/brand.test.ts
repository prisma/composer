import { describe, expect, test } from 'bun:test';
import { brand, hiddenState } from './brand.ts';

test('brand() returns the symbol registered under the text of its key', () => {
  expect<symbol>(brand('prisma:secret-box')).toBe(Symbol.for('prisma:secret-box'));
});

describe('hiddenState()', () => {
  test('gives each object its own state, undefined included', () => {
    const states = hiddenState<string | undefined>();
    const [a, b] = [{}, {}];
    states.set(a, 'a');
    states.set(b, undefined);
    expect(states.of(a)).toBe('a');
    expect(states.of(b)).toBeUndefined();
  });

  test('throws for a copy, which has the members of the original and none of its state', () => {
    const states = hiddenState<string>();
    const original = {};
    states.set(original, 'a');
    expect(() => states.of({ ...original })).toThrow('This object is a copy');
  });
});
