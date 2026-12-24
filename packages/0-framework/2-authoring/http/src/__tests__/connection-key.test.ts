import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  HTTP_ACCEPTED_KEYS_ENV,
  HTTP_CONNECTION_KEY,
  httpConnectionKey,
  isHttpConnectionKey,
} from '../connection-key.ts';
import { rawHttp } from '../raw-http.ts';

describe('a key on a raw HTTP connection', () => {
  afterEach(() => {
    delete process.env[HTTP_ACCEPTED_KEYS_ENV];
  });

  test('is a need under its own brand, which rawHttp() does not have', () => {
    expect(httpConnectionKey().brand).toBe(HTTP_CONNECTION_KEY);
    expect(Object.keys(rawHttp().connection.params)).toEqual(['url']);
  });

  test('is accepted only when it is in the provisioned set', () => {
    process.env[HTTP_ACCEPTED_KEYS_ENV] = '["key-a"]';
    expect(isHttpConnectionKey('key-a')).toBe(true);
    expect(isHttpConnectionKey('key-b')).toBe(false);
  });

  test('is refused when the deploy provisioned no set', () => {
    expect(isHttpConnectionKey('key-a')).toBe(false);
  });

  test('stays off the published API', () => {
    const barrel = fs.readFileSync(path.join(import.meta.dir, '..', 'exports', 'index.ts'), 'utf8');
    expect(barrel).not.toContain('connection-key');
  });
});
