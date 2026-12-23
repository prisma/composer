import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

test('the built local streams server stores and returns events under Node', () => {
  const program = path.join(import.meta.dir, 'local-streams-server-under-node.mjs');
  const { status, stderr } = spawnSync('node', [program], { encoding: 'utf8', timeout: 30_000 });
  expect({ status, stderr }).toEqual({ status: 0, stderr: expect.any(String) });
}, 40_000);
