import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  compareSources,
  patchOf,
  reportOurChanges,
  reportTheirChanges,
} from './compare-prisma-provider.mjs';

describe('compare-prisma-provider', () => {
  let root;
  const tree = (side) => join(root, side, 'packages/prisma/src');
  const write = (side, file, content) => {
    mkdirSync(dirname(join(tree(side), file)), { recursive: true });
    writeFileSync(join(tree(side), file), content);
  };

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'compare-prisma-provider-'));
    write('a', 'App.ts', 'same\n');
    write('b', 'App.ts', 'same\n');
    write('a', 'internal/Refs.ts', 'old\n');
    write('b', 'internal/Refs.ts', 'new\n');
    write('a', 'Compute.ts', 'gone\n');
    write('b', 'New.ts', 'new\n');
    write('b', '__tests__/New.test.ts', 'test\n');
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it('sorts files by what happened to them, without tests', () => {
    assert.deepEqual(compareSources(tree('a'), tree('b')), {
      identical: ['App.ts'],
      changed: ['internal/Refs.ts'],
      added: ['New.ts'],
      removed: ['Compute.ts'],
    });
  });

  it("prints a patch from the first tree to the second, at the file's path in Alchemy's repository", () => {
    const lines = patchOf(root, 'internal/Refs.ts').split('\n');
    assert.equal(
      lines[0],
      'diff --git a/packages/prisma/src/internal/Refs.ts b/packages/prisma/src/internal/Refs.ts',
    );
    assert.ok(lines.includes('--- a/packages/prisma/src/internal/Refs.ts'));
    assert.ok(lines.includes('+++ b/packages/prisma/src/internal/Refs.ts'));
    assert.deepEqual(lines.slice(-4, -1), ['@@ -1 +1 @@', '-old', '+new']);
  });

  const applyTo = (side, report, ...flags) =>
    spawnSync('git', ['apply', ...flags, '-'], {
      cwd: join(root, side),
      input: report,
      encoding: 'utf-8',
    });

  it('prints patches git accepts when the last context line is blank', () => {
    write('a', 'Bucket.ts', 'old\n\n');
    write('b', 'Bucket.ts', 'new\n\n');
    const report = reportTheirChanges(root, '1 to 2', ['Bucket.ts', 'internal/Refs.ts']);
    assert.ok(report.includes('\n+new\n \n'));
    const { status, stderr } = applyTo('a', report, '--check');
    assert.equal(status, 0, stderr);
  });

  it('leaves our notice and Providers.ts out of the patches, and says so in the list', () => {
    write('a', 'Project.ts', 'one\ntwo\n');
    write('b', 'Project.ts', '// Modified by Prisma: why.\none\nTWO\n');
    write('a', 'Providers.ts', 'wiring\n');
    write('b', 'Providers.ts', 'tag\n');
    const report = reportOurChanges(root, 'theirs@1');
    assert.match(report, /^ {2}Project\.ts \(our notice line is left out of the diff\)$/m);
    assert.match(report, /^ {2}Providers\.ts \(no diff: /m);
    assert.ok(!report.includes('Modified by Prisma'));
    assert.ok(!report.includes('+++ b/packages/prisma/src/Providers.ts'));
    const { status, stderr } = applyTo('a', report);
    assert.equal(status, 0, stderr);
    assert.equal(readFileSync(join(tree('a'), 'Project.ts'), 'utf-8'), 'one\nTWO\n');
  });
});
