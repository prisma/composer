import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./promote-release.ts', import.meta.url));

// Checks the promotion of a release 0.47.0 that pins one ORM package at 8.0.1, against a stand-in
// npm. `ormLatest` and `latest` are the current latest of the ORM package and of Composer, and
// `ormStatus` is the registry's HTTP status for the ORM package.
function check({
  latest = '0.46.0',
  ormLatest,
  ormStatus = 200,
  ormPublished = true,
  allowDowngrade = false,
}: {
  latest?: string;
  ormLatest?: string;
  ormStatus?: number;
  ormPublished?: boolean;
  allowDowngrade?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'promote-release-'));
  try {
    for (const [folder, name] of [
      ['a', '@prisma/composer-prisma-cloud'],
      ['b', '@prisma/composer'],
    ] as const) {
      const manifestDir = join(dir, 'release', 'packages', '9-public', folder);
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(join(manifestDir, 'package.json'), JSON.stringify({ name }));
    }
    writeFileSync(join(dir, 'release', 'package.json'), '{"version":"0.47.0"}');
    const answers: Record<string, string> = {
      '@prisma/composer@0.47.0 version': '0.47.0',
      '@prisma/composer@0.47.0 dependencies --json': '{"@prisma/orm-toolchain":"8.0.1"}',
      '@prisma/composer@0.47.0 peerDependencies --json': '',
      '@prisma/composer-prisma-cloud@0.47.0 version': '0.47.0',
      '@prisma/composer-prisma-cloud@0.47.0 dependencies --json': '',
      '@prisma/composer-prisma-cloud@0.47.0 peerDependencies --json': '',
      '@prisma/orm-toolchain@8.0.1 version': ormPublished ? '8.0.1' : '',
    };
    writeFileSync(
      join(dir, 'npm'),
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        ...Object.entries(answers).map(([args, answer]) => `  "view ${args}") echo '${answer}';;`),
        '  *) echo "unexpected: $*" >&2; exit 1;;',
        'esac',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'curl'),
      [
        '#!/usr/bin/env bash',
        'status=200',
        'case "${@: -1}" in',
        `  */@prisma%2fcomposer/dist-tags | */@prisma%2fcomposer-prisma-cloud/dist-tags) latest='${latest}';;`,
        `  */@prisma%2form-toolchain/dist-tags) latest='${ormLatest}'; status=${ormStatus};;`,
        '  *) exit 1;;',
        'esac',
        'if [ "$status" != 200 ]; then printf "\\n$status"; echo "curl: (22) HTTP $status" >&2; exit 22; fi',
        'printf \'{"latest":"%s"}\\n200\' "$latest"',
        '',
      ].join('\n'),
    );
    for (const name of ['npm', 'curl']) chmodSync(join(dir, name), 0o755);
    const planFile = join(dir, 'plan.json');
    const result = spawnSync(
      process.execPath,
      [
        script,
        '0.47.0',
        '--release-root',
        join(dir, 'release'),
        '--plan-out',
        planFile,
        ...(allowDowngrade ? ['--allow-downgrade'] : []),
      ],
      { encoding: 'utf8', env: { PATH: `${dir}:${process.env['PATH']}` } },
    );
    return {
      status: result.status,
      log: `${result.stdout}${result.stderr}`,
      plan: existsSync(planFile) ? JSON.parse(readFileSync(planFile, 'utf8')) : undefined,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plan = {
  version: '0.47.0',
  packages: [
    { name: '@prisma/composer', version: '0.47.0' },
    { name: '@prisma/composer-prisma-cloud', version: '0.47.0' },
  ],
  waitsFor: [{ name: '@prisma/orm-toolchain', version: '8.0.1' }],
};

describe('promote-release.ts', () => {
  it("passes while the ORM's latest is older than the pin, and says what the promotion waits for", () => {
    const result = check({ ormLatest: '8.0.0-rc.30' });
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.plan, plan);
    assert.match(
      result.log,
      /^::notice::If promoted now, latest would not move until .*@prisma\/orm-toolchain@8\.0\.1 \(latest is 8\.0\.0-rc\.30\)/m,
    );
  });

  it('gives no notice when the pin is at latest, but still has the promotion check it', () => {
    const result = check({ ormLatest: '8.0.1' });
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.plan, plan);
    assert.doesNotMatch(result.log, /::notice::/);
  });

  it('waits for a pinned package whose latest the registry does not have', () => {
    const result = check({ ormStatus: 404 });
    assert.equal(result.status, 0, result.log);
    assert.match(result.log, /@prisma\/orm-toolchain@8\.0\.1 \(latest is not set\)/);
  });

  it('stops, and says why, when reading a latest fails', () => {
    const result = check({ ormStatus: 503 });
    assert.notEqual(result.status, 0);
    assert.match(
      result.log,
      /Reading the latest of @prisma\/orm-toolchain failed: curl: \(22\) HTTP 503/,
    );
    assert.equal(result.plan, undefined);
  });

  for (const [what, options, message] of [
    [
      'a pinned version that is not on npm',
      { ormLatest: '8.0.0-rc.30', ormPublished: false },
      /not on npm/,
    ],
    ['an ORM latest newer than the pin', { ormLatest: '8.0.2' }, /ORM's latest is newer/],
    [
      'an ORM latest newer than the pin, in a rollback',
      { ormLatest: '8.0.2', latest: '0.48.0', allowDowngrade: true },
      /ORM's latest is newer/,
    ],
    [
      "a rollback to a release that pins an ORM newer than the ORM's latest",
      { ormLatest: '8.0.0-rc.30', latest: '0.48.0', allowDowngrade: true },
      /Move the ORM's latest to those versions first/,
    ],
    [
      'a move back without allow-downgrade',
      { ormLatest: '8.0.1', latest: '0.48.0' },
      /allow-downgrade/,
    ],
  ] as const) {
    it(`refuses ${what}`, () => {
      const result = check(options);
      assert.equal(result.status, 1, result.log);
      assert.match(result.log, message);
      assert.equal(result.plan, undefined);
    });
  }

  it("rolls back once the ORM's latest is the pinned version", () => {
    const result = check({ ormLatest: '8.0.1', latest: '0.48.0', allowDowngrade: true });
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.plan, plan);
  });
});
