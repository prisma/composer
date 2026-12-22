import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertCanonicalBase,
  computeNextMinor,
  latestDevVersionOf,
  nextDevVersion,
  parseVersion,
  planDispatchPublish,
  planPushPublish,
} from './determine-version-utils.ts';

describe('parseVersion', () => {
  it('parses a clean release', () => {
    assert.deepEqual(parseVersion('0.7.0'), { major: 0, minor: 7, patch: 0 });
  });

  it('parses a multi-digit version', () => {
    assert.deepEqual(parseVersion('12.34.567'), { major: 12, minor: 34, patch: 567 });
  });

  it('tolerates a pre-release suffix', () => {
    assert.deepEqual(parseVersion('0.7.0-dev.5'), { major: 0, minor: 7, patch: 0 });
    assert.deepEqual(parseVersion('1.2.3-foo'), { major: 1, minor: 2, patch: 3 });
  });
});

describe('computeNextMinor', () => {
  it('advances 0.7.0 to 0.8.0', () => {
    assert.equal(computeNextMinor('0.7.0'), '0.8.0');
  });

  it('zeros the patch component', () => {
    assert.equal(computeNextMinor('1.2.5'), '1.3.0');
  });

  it('ignores pre-release suffixes on the input', () => {
    assert.equal(computeNextMinor('0.7.0-dev.5'), '0.8.0');
  });
});

describe('assertCanonicalBase', () => {
  it('accepts a clean release', () => {
    assert.doesNotThrow(() => assertCanonicalBase('0.7.0'));
    assert.doesNotThrow(() => assertCanonicalBase('1.2.3'));
  });

  it('rejects a pre-release suffix', () => {
    assert.throws(() => assertCanonicalBase('0.7.0-dev.1'), /not canonical/);
  });

  it('rejects a missing component', () => {
    assert.throws(() => assertCanonicalBase('0.7'), /not canonical/);
  });

  it('rejects an empty string', () => {
    assert.throws(() => assertCanonicalBase(''), /not canonical/);
  });

  it('rejects components with leading zeros', () => {
    assert.throws(() => assertCanonicalBase('01.2.3'), /not canonical/);
    assert.throws(() => assertCanonicalBase('1.02.3'), /not canonical/);
    assert.throws(() => assertCanonicalBase('1.2.03'), /not canonical/);
  });
});

describe('nextDevVersion', () => {
  it('continues the counter when the dev tag is on the same base', () => {
    assert.equal(nextDevVersion('0.8.0', '0.8.0-dev.4'), '0.8.0-dev.5');
  });

  it('restarts at dev.1 when the dev tag is on an older base', () => {
    assert.equal(nextDevVersion('0.8.0', '0.6.0-dev.23'), '0.8.0-dev.1');
  });

  it('starts at dev.1 when there is no dev tag at all', () => {
    assert.equal(nextDevVersion('0.8.0', undefined), '0.8.0-dev.1');
  });

  it('starts at dev.1 when the dev tag is not a dev shape', () => {
    assert.equal(nextDevVersion('0.8.0', '0.8.0'), '0.8.0-dev.1');
  });
});

describe('latestDevVersionOf', () => {
  it('counts a tagged build that the registry does not show yet', () => {
    assert.equal(
      latestDevVersionOf('0.45.0', ['0.45.0-dev.8', '0.45.0-dev.9', '0.45.0-dev.10']),
      '0.45.0-dev.10',
    );
  });

  it('counts a registry build that has no tag', () => {
    assert.equal(latestDevVersionOf('0.45.0', ['0.45.0-dev.10', '0.45.0-dev.9']), '0.45.0-dev.10');
  });

  it('ignores builds of other releases, and tags that are not versions', () => {
    assert.equal(latestDevVersionOf('0.46.0', ['0.45.0-dev.9', '0.46.0-dev.old', '']), undefined);
  });
});

describe('planPushPublish', () => {
  it('publishes a dev build when the root version is unchanged', () => {
    assert.deepEqual(
      planPushPublish('0.8.0', { available: true, version: '0.8.0' }, '0.8.0-dev.4'),
      { version: '0.8.0-dev.5', tag: 'dev', release: false },
    );
  });

  it('publishes a release under next plus a dev follow-up when the root version changed', () => {
    assert.deepEqual(
      planPushPublish('0.9.0', { available: true, version: '0.8.0' }, '0.8.0-dev.7'),
      { version: '0.9.0', tag: 'next', release: true, devVersion: '0.9.0-dev.1' },
    );
  });

  it('continues the dev counter on a release rerun whose dev build already landed', () => {
    assert.deepEqual(
      planPushPublish('0.9.0', { available: true, version: '0.8.0' }, '0.9.0-dev.1'),
      { version: '0.9.0', tag: 'next', release: true, devVersion: '0.9.0-dev.2' },
    );
  });

  it('keeps a dev build on dev after a release on the same base', () => {
    assert.deepEqual(
      planPushPublish('0.9.0', { available: true, version: '0.9.0' }, '0.9.0-dev.1'),
      { version: '0.9.0-dev.2', tag: 'dev', release: false },
    );
  });

  it('falls back to a dev build when the previous version could not be read', () => {
    assert.deepEqual(planPushPublish('0.9.0', { available: false }, '0.8.0-dev.7'), {
      version: '0.9.0-dev.1',
      tag: 'dev',
      release: false,
    });
  });

  it('treats a previous package.json without a version as a release bump', () => {
    assert.deepEqual(planPushPublish('0.9.0', { available: true, version: undefined }, undefined), {
      version: '0.9.0',
      tag: 'next',
      release: true,
      devVersion: '0.9.0-dev.1',
    });
  });
});

describe('planDispatchPublish', () => {
  it('re-publishes a release under next when the input is blank', () => {
    for (const input of [undefined, '', '  ']) {
      assert.deepEqual(planDispatchPublish('0.9.0', input), {
        version: '0.9.0',
        tag: 'next',
        release: true,
      });
    }
  });

  it('publishes under another tag without counting as a release', () => {
    assert.deepEqual(planDispatchPublish('0.9.0', 'beta'), {
      version: '0.9.0',
      tag: 'beta',
      release: false,
    });
  });

  it('refuses latest, which only promotion moves', () => {
    assert.throws(
      () => planDispatchPublish('0.9.0', 'latest'),
      /cannot publish under "latest".*promote-version=0\.9\.0/,
    );
  });

  it('refuses dev, which holds dev builds', () => {
    assert.throws(() => planDispatchPublish('0.9.0', 'dev'), /cannot publish under "dev"/);
  });
});
