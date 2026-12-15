import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { compareSources, patchOf } from './compare-prisma-provider.mjs';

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
});
