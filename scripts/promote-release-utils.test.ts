import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assertReleaseVersion,
  collectOrmPins,
  isOlderRelease,
  ormPinsNotLatest,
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

describe('promotionPlan', () => {
  it('lists every package at the release version', () => {
    assert.deepEqual(promotionPlan('0.41.0', ['@prisma/composer', '@prisma/composer-cli']), {
      version: '0.41.0',
      packages: [
        { name: '@prisma/composer', version: '0.41.0' },
        { name: '@prisma/composer-cli', version: '0.41.0' },
      ],
    });
  });
});

describe('isOlderRelease', () => {
  it('compares each part as a number', () => {
    assert.equal(isOlderRelease('0.9.0', '0.10.0'), true);
    assert.equal(isOlderRelease('0.10.0', '0.9.0'), false);
    assert.equal(isOlderRelease('1.0.0', '0.99.99'), false);
    assert.equal(isOlderRelease('0.41.0', '0.41.0'), false);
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

describe('ormPinsNotLatest', () => {
  it('returns the pins whose package latest is elsewhere', () => {
    const latest: Record<string, string> = {
      '@prisma/orm-toolchain': '8.0.0-rc.26',
      '@prisma/orm-postgres': '8.0.0-rc.25',
    };
    assert.deepEqual(
      ormPinsNotLatest(
        [
          { name: '@prisma/orm-toolchain', version: '8.0.0-rc.26' },
          { name: '@prisma/orm-postgres', version: '8.0.0-rc.26' },
          { name: '@prisma/orm-framework', version: '8.0.0-rc.26' },
        ],
        (name) => latest[name],
      ),
      [
        { name: '@prisma/orm-postgres', version: '8.0.0-rc.26' },
        { name: '@prisma/orm-framework', version: '8.0.0-rc.26' },
      ],
    );
  });
});
