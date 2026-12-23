import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataRoot = mkdtempSync(join(tmpdir(), 'local-streams-server-'));
process.env['DS_LOCAL_DATA_ROOT'] = dataRoot;
try {
  const { startLocalStreamsServer } = await import('../dist/streams/testing.mjs');
  const server = await startLocalStreamsServer({ name: 'node', port: 0 });
  const url = `${server.exports.http.url}/v1/stream/events`;
  const headers = { 'content-type': 'application/json' };
  await fetch(url, { method: 'PUT', headers });
  await fetch(url, { method: 'POST', headers, body: '[{"id":1}]' });
  const events = await (await fetch(`${url}?offset=-1`)).json();
  await server.close();
  assert.deepEqual(events, [{ id: 1 }]);
  console.log(`Node ${process.version}: the local streams server stored and returned an event.`);
} finally {
  rmSync(dataRoot, { recursive: true, force: true });
}
