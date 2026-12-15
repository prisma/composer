import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ormEngineViolations } from './check-orm-engine.mjs';

const toolchain = (engine) => ({ name: '@prisma/orm-toolchain', version: '8.0.0-rc.29', engine });

describe('ormEngineViolations', () => {
  it('accepts ORM packages that require the engine Composer pins, with no override', () => {
    assert.deepEqual(
      ormEngineViolations({
        engine: '0.11.0',
        ormPackages: [
          toolchain('0.11.0'),
          { ...toolchain(undefined), name: '@prisma/orm-framework' },
        ],
        overrides: { '@prisma/composer': 'workspace:*' },
      }),
      [],
    );
  });

  it('names an ORM package that requires another engine, and the fix', () => {
    const [violation, ...rest] = ormEngineViolations({
      engine: '0.11.0',
      ormPackages: [toolchain('0.10.4')],
      overrides: {},
    });
    assert.deepEqual(rest, []);
    assert.match(
      violation,
      /@prisma\/orm-toolchain@8\.0\.0-rc\.29 requires @prisma\/cli-engine 0\.10\.4, but Composer pins 0\.11\.0/,
    );
    assert.match(violation, /Move the ORM pin to the ORM release that requires this engine/);
  });

  it('refuses an override of the engine, under any key form', () => {
    for (const key of [
      '@prisma/cli-engine',
      'prisma>@prisma/cli-engine',
      '@prisma/cli-engine@>=0.10',
    ]) {
      const violations = ormEngineViolations({
        engine: '0.11.0',
        ormPackages: [toolchain('0.11.0')],
        overrides: { [key]: '0.11.0' },
      });
      assert.equal(violations.length, 1);
      assert.match(violations[0], /remove the override/);
    }
  });
});
