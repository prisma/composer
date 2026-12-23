import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assertReleaseVersion,
  checkOrmPins,
  collectOrmPins,
  isOlderVersion,
  isRollback,
  planPromotion,
  promotionPlan,
} from './promote-release-utils.ts';

describe('assertReleaseVersion', () => {
  it('accepts a release version', () => {
    assert.doesNotThrow(() => assertReleaseVersion('0.41.0'));
  });

  it('refuses dev builds, ranges and tags', () => {
    for (const version of ['0.41.0-dev.1', '^0.41.0', 'next', '', 'v0.41.0']) {
      assert.throws(() => assertReleaseVersion(version), /not a release version/);
    }
  });
});

describe('planPromotion', () => {
  it('moves latest on every package that has the version', () => {
    assert.deepEqual(
      planPromotion('0.41.0', [
        { name: 'a', hasVersion: true, latest: '0.40.0' },
        { name: 'b', hasVersion: true, latest: undefined },
      ]),
      {
        missing: [],
        moves: [
          { name: 'a', from: '0.40.0', back: false },
          { name: 'b', from: undefined, back: false },
        ],
        unchanged: [],
      },
    );
  });

  it('reports packages missing the version', () => {
    assert.deepEqual(
      planPromotion('0.41.0', [{ name: 'b', hasVersion: false, latest: '0.40.0' }]).missing,
      ['b'],
    );
  });

  it('leaves packages already on the version alone, so a second run changes nothing', () => {
    const promotion = planPromotion('0.41.0', [{ name: 'a', hasVersion: true, latest: '0.41.0' }]);
    assert.deepEqual(promotion.unchanged, ['a']);
    assert.deepEqual(promotion.moves, []);
  });

  it('marks a move back to an older release', () => {
    assert.deepEqual(
      planPromotion('0.39.0', [{ name: 'a', hasVersion: true, latest: '0.40.0' }]).moves,
      [{ name: 'a', from: '0.40.0', back: true }],
    );
  });
});

describe('isRollback', () => {
  const moving = (...froms: string[]) =>
    planPromotion(
      '0.46.0',
      ['0.46.0', ...froms].map((latest, i) => ({ name: `p${i}`, hasVersion: true, latest })),
    );

  it('is a run allowed to go back, in which every move left goes back', () => {
    assert.equal(isRollback(moving('0.47.0', '0.47.0'), true), true);
    assert.equal(isRollback(moving('0.47.0'), false), false);
    assert.equal(isRollback(moving('0.47.0', '0.45.0'), true), false);
    assert.equal(isRollback(moving(), true), false);
  });
});

describe('promotionPlan', () => {
  it('lists every package at the release version, and every ORM pin the promotion waits for', () => {
    assert.deepEqual(
      promotionPlan(
        '0.41.0',
        ['@prisma/composer', '@prisma/composer-cli'],
        [{ name: '@prisma/orm-toolchain', version: '8.0.0-rc.26' }],
      ),
      {
        version: '0.41.0',
        packages: [
          { name: '@prisma/composer', version: '0.41.0' },
          { name: '@prisma/composer-cli', version: '0.41.0' },
        ],
        waitsFor: [{ name: '@prisma/orm-toolchain', version: '8.0.0-rc.26' }],
      },
    );
  });
});

describe('isOlderVersion', () => {
  it('orders versions by Semantic Versioning precedence, prerelease identifiers included', () => {
    const ordered = [
      '0.9.0',
      '0.10.0',
      '1.0.0',
      '8.0.0-rc.9',
      '8.0.0-rc.30',
      '8.0.0',
      '8.0.1-dev.1',
      '8.0.1-ea',
      '8.0.1-ea.0',
      '8.0.1',
      '8.0.2',
      '8.1.0-dev.1',
      '10.0.0',
    ];
    for (const [i, a] of ordered.entries()) {
      for (const [j, b] of ordered.entries()) {
        assert.equal(isOlderVersion(a, b), i < j, `${a} against ${b}`);
      }
    }
  });
});

describe('collectOrmPins', () => {
  it('collects exact Prisma ORM pins from dependencies and peer dependencies, once each', () => {
    assert.deepEqual(
      collectOrmPins([
        {
          dependencies: { '@prisma/orm-toolchain': '8.0.0-rc.26', effect: '4.1.4' },
          peerDependencies: { '@prisma/orm-postgres': '8.0.0-rc.26' },
        },
        { dependencies: { '@prisma/orm-toolchain': '8.0.0-rc.26' } },
      ]),
      [
        { name: '@prisma/orm-toolchain', version: '8.0.0-rc.26' },
        { name: '@prisma/orm-postgres', version: '8.0.0-rc.26' },
      ],
    );
  });

  it('ignores ranges and packages outside the ORM', () => {
    assert.deepEqual(
      collectOrmPins([
        {
          dependencies: { '@prisma/orm-toolchain': '^8.0.0', '@prisma/cli-engine': '0.10.4' },
        },
        {},
      ]),
      [],
    );
  });
});

describe('checkOrmPins', () => {
  const pin = { name: '@prisma/orm-toolchain', version: '8.0.1' };
  const check = (hasVersion: boolean, latest: string | undefined) => {
    const { missing, superseded, waiting } = checkOrmPins([{ ...pin, hasVersion, latest }]);
    return { missing: missing.length, superseded: superseded.length, waiting: waiting.length };
  };

  it('has nothing to report for a pin that is at latest', () => {
    assert.deepEqual(check(true, '8.0.1'), { missing: 0, superseded: 0, waiting: 0 });
  });

  it('waits for a pin whose latest is older, unset or a dev build', () => {
    for (const latest of ['8.0.0-rc.30', '8.0.1-ea.0', undefined, '8.1.0-dev.1']) {
      assert.deepEqual(check(true, latest), { missing: 0, superseded: 0, waiting: 1 }, latest);
    }
  });

  it('reports a pin whose latest is a newer release', () => {
    for (const latest of ['8.0.2', '8.1.0-rc.1']) {
      assert.deepEqual(check(true, latest), { missing: 0, superseded: 1, waiting: 0 }, latest);
    }
  });

  it('reports a pin that is not on npm, whatever its latest', () => {
    for (const latest of ['8.0.0-rc.30', '8.0.2', undefined]) {
      assert.deepEqual(check(false, latest), { missing: 1, superseded: 0, waiting: 0 }, latest);
    }
  });
});
