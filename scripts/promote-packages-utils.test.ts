import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assertReleaseVersion, planPromotion } from './promote-packages-utils.ts';

describe('assertReleaseVersion', () => {
  it('accepts a release version', () => {
    assert.doesNotThrow(() => assertReleaseVersion('0.41.0'));
  });

  it('refuses dev builds, ranges and tags', () => {
    for (const version of ['0.41.0-dev.1', '^0.41.0', 'rc', '', 'v0.41.0']) {
      assert.throws(() => assertReleaseVersion(version), /not a release version/);
    }
  });
});

describe('planPromotion', () => {
  it('moves latest on every package that has the version', () => {
    assert.deepEqual(
      planPromotion('0.41.0', [
        { name: 'a', hasVersion: true, latest: '0.40.0' },
        { name: 'b', hasVersion: true, latest: '0.40.0' },
      ]),
      { missing: [], toMove: ['a', 'b'], alreadyLatest: [] },
    );
  });

  it('reports packages missing the version', () => {
    assert.deepEqual(
      planPromotion('0.41.0', [
        { name: 'a', hasVersion: true, latest: '0.40.0' },
        { name: 'b', hasVersion: false, latest: '0.40.0' },
      ]),
      { missing: ['b'], toMove: ['a'], alreadyLatest: [] },
    );
  });

  it('leaves packages already on the version alone, so a second run changes nothing', () => {
    assert.deepEqual(
      planPromotion('0.41.0', [
        { name: 'a', hasVersion: true, latest: '0.41.0' },
        { name: 'b', hasVersion: true, latest: undefined },
      ]),
      { missing: [], toMove: ['b'], alreadyLatest: ['a'] },
    );
  });
});
