import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readOrCreateFingerprintKey } from '../dev-secrets.ts';

let devDir: string;
let scope: { devDir: string; app: string };

beforeEach(() => {
  devDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-target-dev-secrets-')), 'dev');
  scope = { devDir, app: 'shop' };
});

afterEach(() => {
  fs.rmSync(path.dirname(devDir), { recursive: true, force: true });
});

test('two first runs that create the key at the same time get the same key', async () => {
  const keys = await Promise.all(
    Array.from({ length: 8 }, () => readOrCreateFingerprintKey(scope)),
  );

  for (const key of keys) expect(key).toEqual(keys[0] ?? new Uint8Array());
  expect(fs.readdirSync(path.join(devDir, 'apps', 'shop'))).toEqual(['fingerprint.key']);
});

test('a later run reads the key the first run created', async () => {
  const first = await readOrCreateFingerprintKey(scope);

  expect(await readOrCreateFingerprintKey(scope)).toEqual(first);
});

test('two apps in one environment have different keys, each readable only by its owner', async () => {
  const shop = await readOrCreateFingerprintKey(scope);
  const other = await readOrCreateFingerprintKey({ devDir, app: 'other' });

  expect(other).not.toEqual(shop);
  // Windows has no POSIX file modes, and local dev does not run there.
  if (process.platform === 'win32') return;
  for (const app of ['shop', 'other']) {
    const file = path.join(devDir, 'apps', app, 'fingerprint.key');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  }
});
