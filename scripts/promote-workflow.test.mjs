import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8'),
);
const moveStep = workflow.jobs.promote.steps.find((step) => step.id === 'move');
const markStep = workflow.jobs['mark-latest'].steps.at(-1);
const semverLt = workflow.env.SEMVER_LT;

function read(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// Runs the move step against a stand-in registry client that logs its calls. `latest` gives a
// package's current latest; `missing` lists name@version the registry lacks; `failing` lists
// name@version whose move of latest fails; `unticked` lists packages whose trusted publisher
// refuses every tag change; `removalFails` lists packages whose throwaway tag cannot be removed.
function runMove(
  plan,
  {
    version = plan.version,
    latest = {},
    missing = [],
    failing = [],
    unticked = [],
    removalFails = [],
    allowDowngrade = false,
    lookupFailsOnce = [],
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'promote-move-'));
  try {
    const calls = join(dir, 'calls');
    const list = (values) => values.map((value) => `"${value}"`).join(' ');
    writeFileSync(
      join(dir, 'npm'),
      [
        '#!/bin/bash',
        `echo "$*" >> "${calls}"`,
        'if [ "$1" = view ] && [ "$3" = version ]; then',
        `  for m in ${list(missing)}; do [ "$m" = "$2" ] && exit 0; done`,
        '  echo "${2##*@}"; exit 0',
        'fi',
        'if [ "$1" = view ]; then',
        `  for f in ${list(lookupFailsOnce)}; do [ "$f" = "$2" ] && [ ! -e "${dir}/lookup-failed" ] && touch "${dir}/lookup-failed" && exit 1; done`,
        ...Object.entries(latest).map(
          ([name, current]) => `  [ "$2" = "${name}" ] && echo "${current}" && exit 0`,
        ),
        '  echo 0.0.0; exit 0',
        'fi',
        `for r in ${list(removalFails)}; do [ "$2" = rm ] && [ "$3" = "$r" ] && exit 1; done`,
        `for u in ${list(unticked)}; do [ "$1" = dist-tag ] && [ "\${3%@*}" = "$u" ] && exit 1; done`,
        `for f in ${list(failing)}; do [ "$f" = "$3" ] && [ "$4" = latest ] && exit 1; done`,
        'exit 0',
        '',
      ].join('\n'),
    );
    chmodSync(join(dir, 'npm'), 0o755);
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-e', '-c', moveStep.run], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        PLAN: JSON.stringify(plan),
        VERSION: version,
        RUNNER_TEMP: dir,
        GITHUB_RUN_ID: '7',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_OUTPUT: output,
        SEMVER_LT: semverLt,
        ALLOW_DOWNGRADE: String(allowDowngrade),
      },
    });
    return {
      status: result.status,
      log: `${result.stdout}${result.stderr}`,
      moves: read(calls)
        .split('\n')
        .filter((line) => line.startsWith('dist-tag add') && line.endsWith(' latest')),
      probes: read(calls)
        .split('\n')
        .filter((line) => line.endsWith(' promote-check-7-1')),
      output: read(output).trim(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plan = {
  version: '0.46.0',
  packages: ['@prisma/composer', '@prisma/composer-cli', '@prisma/composer-prisma-cloud'].map(
    (name) => ({ name, version: '0.46.0' }),
  ),
};

describe('the promotion jobs of publish.yml', () => {
  it('give the npm identity only to the job that runs no repository code and cannot write the repository', () => {
    const { publish, check, promote } = workflow.jobs;
    assert.equal(promote.environment, 'npm-promote');
    assert.deepEqual(promote.permissions, { 'id-token': 'write' });
    assert.ok(promote.steps.every((step) => step.uses === undefined));
    assert.deepEqual(check.permissions, { contents: 'read' });
    assert.deepEqual(workflow.jobs['mark-latest'].permissions, { contents: 'write' });
    assert.deepEqual(workflow.permissions, {});
    assert.match(promote.if, /refs\/heads\/main/);
    assert.match(promote.if, /!inputs\.dry-run/);
    assert.match(promote.if, /inputs\.promote-version != ''/);
    assert.match(check.if, /inputs\.promote-version != ''/);
    assert.match(publish.if, /inputs\.promote-version == ''/);
  });

  it('use no stored npm token and write no npm credentials', () => {
    const jobs = ['check', 'promote', 'mark-latest'].map((name) => workflow.jobs[name]);
    const envKeys = [
      workflow.env,
      ...jobs.flatMap((job) => [job.env, ...job.steps.map((step) => step.env)]),
    ].flatMap((env) => Object.keys(env ?? {}));
    assert.ok(
      !envKeys.some((key) => /NODE_AUTH_TOKEN|NPM_.*TOKEN|NPM_CONFIG/.test(key)),
      envKeys.join(', '),
    );
    for (const job of jobs) {
      assert.doesNotMatch(
        JSON.stringify(job),
        /secrets\.|_authToken|NPM_CONFIG_USERCONFIG|\.npmrc/,
      );
    }
  });

  it('install an exact npm version for the promotion', () => {
    const install = workflow.jobs.promote.steps.find((step) => step.name === 'Install npm');
    assert.match(install.run, /npm@\d+\.\d+\.\d+ *$/m);
    assert.match(install.run, /--ignore-scripts/);
  });
});

describe('the inputs', () => {
  function runStep(step, env) {
    return spawnSync('bash', ['-e', '-c', step.run], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    });
  }

  it('a promotion refuses a dist-tag other than the default', () => {
    const step = workflow.jobs.check.steps.find((s) => s.name === 'Check the inputs');
    const promote = { VERSION: '0.46.0', DRY_RUN: 'true' };
    assert.equal(runStep(step, { ...promote, DIST_TAG: 'next' }).status, 0);
    const result = runStep(step, { ...promote, DIST_TAG: 'beta' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /dist-tag is for publishing; a promotion always moves latest/);
  });

  it('a publish refuses allow-downgrade', () => {
    const step = workflow.jobs.publish.steps.find((s) => s.name === 'Check the inputs');
    assert.equal(step.if, '${{ inputs.allow-downgrade }}');
    const result = runStep(step, {});
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /allow-downgrade applies only to a promotion/);
  });
});

describe('concurrency', () => {
  it("keeps promotions out of the publishes' group, and gives every promotion but a real one from main a group per branch, so it cannot replace a waiting real promotion", () => {
    assert.equal(
      workflow.concurrency.group,
      "${{ inputs.promote-version == '' && 'npm-publish' || ((github.ref == 'refs/heads/main' && !inputs.dry-run) && 'npm-promote' || format('npm-promote-dry-run-{0}', github.ref)) }}",
    );
    assert.equal(workflow.concurrency['cancel-in-progress'], false);
  });
});

describe('the npm version check', () => {
  const step = workflow.jobs.promote.steps.find((s) => s.name === 'Check the npm version');

  function accepts(version) {
    const dir = mkdtempSync(join(tmpdir(), 'promote-npm-version-'));
    try {
      writeFileSync(join(dir, 'npm'), `#!/bin/bash\necho ${version}\n`);
      chmodSync(join(dir, 'npm'), 0o755);
      const result = spawnSync('bash', ['-e', '-c', step.run], {
        encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH}`, SEMVER_LT: semverLt },
      });
      return result.status === 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('accepts only an npm that can move a dist-tag through trusted publishing', () => {
    const versions = ['10.9.9', '11.20.9', '11.21.0', '11.21.3', '12.1.9', '12.2.0', '13.0.0'];
    assert.deepEqual(Object.fromEntries(versions.map((v) => [v, accepts(v)])), {
      '10.9.9': false,
      '11.20.9': false,
      '11.21.0': true,
      '11.21.3': true,
      '12.1.9': false,
      '12.2.0': true,
      '13.0.0': true,
    });
  });
});

describe('the permission check before any move', () => {
  it('adds and removes a throwaway tag on every package, even when latest is already there', () => {
    const names = plan.packages.map(({ name }) => name);
    const result = runMove(plan, {
      latest: Object.fromEntries(names.map((name) => [name, '0.46.0'])),
    });
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(
      { moves: result.moves, probes: result.probes },
      {
        moves: [],
        probes: names.flatMap((name) => [
          `dist-tag add ${name}@0.46.0 promote-check-7-1`,
          `dist-tag rm ${name} promote-check-7-1`,
        ]),
      },
    );
  });

  it('moves nothing and names every package whose trusted publisher cannot move tags', () => {
    const result = runMove(plan, {
      unticked: ['@prisma/composer-cli', '@prisma/composer-prisma-cloud'],
    });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.moves, []);
    assert.match(
      result.log,
      /npm refused a tag change on: @prisma\/composer-cli @prisma\/composer-prisma-cloud\. Nothing moved\..*tick "Allow npm dist-tag"/,
    );
  });

  it('warns about a throwaway tag it cannot remove, and still moves, since adding a tag new to the run proved the permission', () => {
    const result = runMove(plan, { removalFails: ['@prisma/composer'] });
    assert.equal(result.status, 0, result.log);
    assert.equal(result.moves.length, 3);
    assert.match(
      result.log,
      /Could not remove the promote-check-7-1 tag from: @prisma\/composer\./,
    );
  });
});

describe('the move step', () => {
  it('moves latest for each package not already there', () => {
    const result = runMove(plan, { latest: { '@prisma/composer': '0.46.0' } });
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(
      { moves: result.moves, output: result.output },
      {
        moves: [
          'dist-tag add @prisma/composer-cli@0.46.0 latest',
          'dist-tag add @prisma/composer-prisma-cloud@0.46.0 latest',
        ],
        output: 'version=0.46.0',
      },
    );
  });

  for (const [what, packages] of [
    ['a name that is not one of ours', [{ name: 'left-pad', version: '0.46.0' }]],
    ['a version that is not the release', [{ name: '@prisma/composer', version: '0.45.0' }]],
    ['a version that is not a version', [{ name: '@prisma/composer', version: '0.46.0 --tag x' }]],
    ['no package', []],
  ]) {
    it(`refuses a plan with ${what}, before any registry call`, () => {
      const result = runMove({ version: '0.46.0', packages });
      assert.notEqual(result.status, 0);
      assert.deepEqual(result.moves, []);
    });
  }

  it('refuses a plan for a release other than the one requested', () => {
    const result = runMove(plan, { version: '0.47.0' });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.moves, []);
    assert.match(result.log, /The plan is for 0\.46\.0, not the requested 0\.47\.0/);
  });

  it('moves nothing when a package is missing from the registry', () => {
    const result = runMove(plan, { missing: ['@prisma/composer-prisma-cloud@0.46.0'] });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.moves, []);
    assert.match(result.log, /@prisma\/composer-prisma-cloud@0\.46\.0 is not on the registry/);
  });

  it('says which packages moved, and that a rerun finishes, when a move fails part-way', () => {
    const result = runMove(plan, { failing: ['@prisma/composer-cli@0.46.0'] });
    assert.notEqual(result.status, 0);
    assert.match(
      result.log,
      /Moved in this run: @prisma\/composer\. Run the workflow again to move the rest/,
    );
    assert.deepEqual(result.moves, [
      'dist-tag add @prisma/composer@0.46.0 latest',
      'dist-tag add @prisma/composer-cli@0.46.0 latest',
      'dist-tag add @prisma/composer-cli@0.46.0 latest',
    ]);
  });
});

describe('semver_lt', () => {
  it('orders versions by Semantic Versioning precedence, prerelease identifiers included', () => {
    const ordered = [
      '0.9.0',
      '0.45.0',
      '0.46.0-dev.9',
      '0.46.0-dev.10',
      '0.46.0',
      '0.46.1',
      '1.0.0-rc.1',
      '1.0.0',
      '10.0.0',
    ];
    const pairs = ordered.flatMap((lower, index) =>
      ordered.slice(index + 1).map((higher) => [lower, higher]),
    );
    const script = [
      semverLt,
      ...pairs.map(
        ([lower, higher]) =>
          `semver_lt ${lower} ${higher} && ! semver_lt ${higher} ${lower} || echo "wrong: ${lower} ${higher}"`,
      ),
      ...ordered.map((version) => `! semver_lt ${version} ${version} || echo "wrong: ${version}"`),
    ].join('\n');
    const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { LC_ALL: 'C' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  });
});

describe('the move step and a plan older than latest', () => {
  const stale = {
    version: '0.46.0',
    packages: [{ name: '@prisma/composer', version: '0.46.0' }],
  };

  it('refuses to move latest back, and moves nothing, when the plan is from an earlier run', () => {
    const result = runMove(stale, { latest: { '@prisma/composer': '0.47.0' } });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.moves, []);
    assert.match(result.log, /from 0\.47\.0 back to 0\.46\.0.*allow-downgrade/);
  });

  it('moves latest back with allow-downgrade on', () => {
    const result = runMove(stale, {
      latest: { '@prisma/composer': '0.47.0' },
      allowDowngrade: true,
    });
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.moves, ['dist-tag add @prisma/composer@0.46.0 latest']);
  });

  it('moves nothing when reading the current latest fails, since a move back cannot be ruled out', () => {
    const result = runMove(stale, {
      latest: { '@prisma/composer': '0.47.0' },
      lookupFailsOnce: ['@prisma/composer'],
    });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.moves, []);
    assert.match(result.log, /Reading the current latest of @prisma\/composer failed/);
  });

  it('treats a latest on a development build as no release, so moving off it is not back', () => {
    const result = runMove(stale, { latest: { '@prisma/composer': '0.47.0-dev.3' } });
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.moves, ['dist-tag add @prisma/composer@0.46.0 latest']);
  });
});

// Runs the mark-latest step against a stand-in GitHub client. `latest` is the tag of GitHub's
// current Latest release; leave it out for a repository with none, or set `lookupFails` for a
// lookup that fails for another reason.
function runMark(version, { latest, lookupFails = false, allowDowngrade = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'promote-mark-'));
  try {
    const calls = join(dir, 'calls');
    writeFileSync(
      join(dir, 'gh'),
      [
        '#!/bin/bash',
        `echo "$*" >> "${calls}"`,
        lookupFails
          ? 'if [ "$1" = api ]; then echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi'
          : latest === undefined
            ? 'if [ "$1" = api ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi'
            : `if [ "$1" = api ]; then echo ${latest}; exit 0; fi`,
        'exit 0',
        '',
      ].join('\n'),
    );
    chmodSync(join(dir, 'gh'), 0o755);
    const result = spawnSync('bash', ['-e', '-c', markStep.run], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        VERSION: version,
        GITHUB_REPOSITORY: 'prisma/composer',
        RUNNER_TEMP: dir,
        SEMVER_LT: semverLt,
        ALLOW_DOWNGRADE: String(allowDowngrade),
      },
    });
    return {
      status: result.status,
      log: `${result.stdout}${result.stderr}`,
      edits: read(calls)
        .split('\n')
        .filter((line) => line.startsWith('release edit')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the mark-latest step', () => {
  const edit = ['release edit v0.46.0 --repo prisma/composer --latest'];

  it('marks the release Latest when it is newer than the current one, or there is none', () => {
    assert.deepEqual(runMark('0.46.0', { latest: 'v0.45.0' }).edits, edit);
    assert.deepEqual(runMark('0.46.0').edits, edit);
  });

  it('refuses to mark an older release Latest, as a rerun of an earlier run would', () => {
    const result = runMark('0.46.0', { latest: 'v0.47.0' });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.edits, []);
    assert.match(result.log, /v0\.47\.0, newer than v0\.46\.0.*allow-downgrade/);
  });

  it('marks nothing when reading the current Latest release fails, since a move back cannot be ruled out', () => {
    const result = runMark('0.46.0', { lookupFails: true });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.edits, []);
    assert.match(result.log, /Reading the repository's Latest release failed/);
  });

  it('marks an older release Latest with allow-downgrade on', () => {
    assert.deepEqual(runMark('0.46.0', { latest: 'v0.47.0', allowDowngrade: true }).edits, edit);
  });
});
