import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { compareSources } from './compare-prisma-provider.mjs';

describe('compareSources', () => {
  let root;
  const write = (tree, file, content) => {
    mkdirSync(dirname(join(root, tree, file)), { recursive: true });
    writeFileSync(join(root, tree, file), content);
  };

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'compare-prisma-provider-'));
    write('ours', 'App.ts', 'same');
    write('upstream', 'App.ts', 'same');
    write('ours', 'internal/Refs.ts', 'ours');
    write('upstream', 'internal/Refs.ts', 'theirs');
    write('ours', 'New.ts', 'ours');
    write('ours', '__tests__/New.test.ts', 'ours');
    write('upstream', 'Compute.ts', 'not copied');
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it('sorts our files, without our tests or the upstream files we did not copy', () => {
    assert.deepEqual(compareSources(join(root, 'ours'), join(root, 'upstream')), {
      identical: ['App.ts'],
      changed: ['internal/Refs.ts'],
      onlyOurs: ['New.ts'],
    });
  });
});
