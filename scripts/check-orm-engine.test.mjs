import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  installedOrmPackages,
  ormDevBuildViolations,
  ormEngineViolations,
} from './check-orm-engine.mjs';

const toolchain = (engine) => ({
  name: '@prisma/orm-toolchain',
  version: '8.0.0-rc.29',
  path: 'node_modules/@prisma/orm-toolchain',
  engine,
});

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
      /@prisma\/orm-toolchain@8\.0\.0-rc\.29 \(node_modules\/@prisma\/orm-toolchain\) requires @prisma\/cli-engine 0\.10\.4, but Composer pins 0\.11\.0/,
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

  it('accepts a range that allows the pinned engine, and refuses one that does not', () => {
    const check = (range) =>
      ormEngineViolations({ engine: '0.11.0', ormPackages: [toolchain(range)], overrides: {} });
    assert.deepEqual(check('>=0.11.0 <0.12.0'), []);
    assert.deepEqual(check('^0.11.0'), []);
    assert.equal(check('~0.10.4').length, 1);
  });
});

describe('ormDevBuildViolations', () => {
  it('accepts ORM releases and release candidates', () => {
    assert.deepEqual(
      ormDevBuildViolations([
        toolchain('0.11.0'),
        { ...toolchain('0.11.0'), version: '8.0.1' },
        { ...toolchain('0.11.0'), version: '8.0.1-ea.0' },
      ]),
      [],
    );
  });

  it('names an ORM dev build, and the fix', () => {
    const [violation, ...rest] = ormDevBuildViolations([
      toolchain('0.11.0'),
      { ...toolchain('0.11.0'), name: '@prisma/orm-framework', version: '8.0.1-dev.122' },
    ]);
    assert.deepEqual(rest, []);
    assert.match(violation, /@prisma\/orm-framework@8\.0\.1-dev\.122 .* is a dev build of the ORM/);
    assert.match(violation, /Move the ORM pins to the ORM release on this engine/);
  });

  it('names a dev build made from a release candidate', () => {
    assert.equal(
      ormDevBuildViolations([{ ...toolchain('0.11.0'), version: '8.0.0-rc.1-dev.3' }]).length,
      1,
    );
  });
});

describe('installedOrmPackages', () => {
  it('finds every installed copy, nested ones included, and does not follow symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'check-orm-engine-'));
    try {
      const install = (dir, name, version, engine) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({ name, version, peerDependencies: { '@prisma/cli-engine': engine } }),
        );
      };
      const modules = join(root, 'node_modules');
      install(
        join(modules, '@prisma', 'orm-toolchain'),
        '@prisma/orm-toolchain',
        '8.0.0',
        '0.11.0',
      );
      install(
        join(modules, 'prisma', 'node_modules', '@prisma', 'orm-toolchain'),
        '@prisma/orm-toolchain',
        '7.9.0',
        '0.10.4',
      );
      install(join(modules, '@prisma', 'cli-engine'), '@prisma/cli-engine', '0.11.0', undefined);
      symlinkSync(join(modules, '@prisma'), join(modules, 'linked'));

      const found = installedOrmPackages(modules).map(({ version, engine }) => ({
        version,
        engine,
      }));
      assert.deepEqual(
        found.sort((a, b) => a.version.localeCompare(b.version)),
        [
          { version: '7.9.0', engine: '0.10.4' },
          { version: '8.0.0', engine: '0.11.0' },
        ],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
