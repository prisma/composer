import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = pathToFileURL(path.join(import.meta.dir, '../dist/streams/testing.mjs')).href;

test('the built local streams server stores and returns events under Node', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'streams-testing-node-'));
  try {
    const program = `
      const { startLocalStreamsServer } = await import(${JSON.stringify(entry)});
      const server = await startLocalStreamsServer({ name: 'node', port: 0 });
      const url = server.exports.http.url + '/v1/stream/events';
      const headers = { 'content-type': 'application/json' };
      await fetch(url, { method: 'PUT', headers });
      await fetch(url, { method: 'POST', headers, body: '[{"id":1}]' });
      console.log(await (await fetch(url + '?offset=-1')).text());
      await server.close();
    `;
    const { status, stdout, stderr } = spawnSync(
      'node',
      ['--input-type=module', '--eval', program],
      {
        encoding: 'utf8',
        env: { ...process.env, DS_LOCAL_DATA_ROOT: dataRoot },
        timeout: 30_000,
      },
    );
    expect({ status, stderr }).toEqual({ status: 0, stderr: expect.any(String) });
    expect(JSON.parse(stdout)).toEqual([{ id: 1 }]);
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
}, 40_000);
