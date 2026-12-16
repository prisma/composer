/**
 * `fsStore`'s contract (local-dev spec § 1): object bytes + a metadata
 * sidecar under a per-bucket directory, dropped-file adoption, path-escape
 * and bucket-name rejection, list pagination, and delete's empty-dir
 * pruning. Driven directly against the returned `ObjectStore`, against a
 * real temp directory — no server involved.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_MAX_KEYS, fsStore } from '../fs-store.ts';
import type { ObjectStore } from '../store.ts';

const TEXT = new TextEncoder();
const BUCKET = 'my-bucket';

let root: string;
let bucketDir: string;
let store: ObjectStore;

function resolver(name: string): string | undefined {
  return name === BUCKET ? bucketDir : undefined;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-s3-protocol-'));
  bucketDir = path.join(root, 'bucket');
  fs.mkdirSync(bucketDir, { recursive: true });
  store = fsStore(resolver);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('put returns a quoted sha256-hex ETag and get round-trips the bytes', async () => {
  const bytes = TEXT.encode('hello world');
  const { etag } = await store.put(BUCKET, 'k', bytes, { contentType: 'text/plain' });
  expect(etag).toBe(`"${createHash('sha256').update(bytes).digest('hex')}"`);

  const got = await store.get(BUCKET, 'k');
  expect(got).not.toBeNull();
  expect(new TextDecoder().decode(got?.bytes)).toBe('hello world');
  expect(got?.etag).toBe(etag);
  expect(got?.contentType).toBe('text/plain');
  expect(got?.size).toBe(bytes.byteLength);
});

test('put writes bytes at <bucketDir>/<key> and a sidecar at <bucketDir>/.meta/<key>.json', async () => {
  await store.put(BUCKET, 'a/b/c', TEXT.encode('x'), { contentType: 'text/plain' });
  expect(fs.existsSync(path.join(bucketDir, 'a/b/c'))).toBe(true);
  const sidecar = JSON.parse(fs.readFileSync(path.join(bucketDir, '.meta/a/b/c.json'), 'utf8'));
  expect(sidecar.contentType).toBe('text/plain');
  expect(typeof sidecar.etag).toBe('string');
});

test('content-type defaults to application/octet-stream', async () => {
  await store.put(BUCKET, 'k', TEXT.encode('x'));
  const got = await store.get(BUCKET, 'k');
  expect(got?.contentType).toBe('application/octet-stream');
});

describe('dropped-file adoption', () => {
  test('a file with no sidecar is a valid object: default content-type, computed etag, sidecar written lazily', async () => {
    const bytes = TEXT.encode('dropped in by hand');
    fs.writeFileSync(path.join(bucketDir, 'dropped'), bytes);
    expect(fs.existsSync(path.join(bucketDir, '.meta/dropped.json'))).toBe(false);

    const got = await store.get(BUCKET, 'dropped');
    expect(got).not.toBeNull();
    expect(got?.contentType).toBe('application/octet-stream');
    expect(got?.etag).toBe(`"${createHash('sha256').update(bytes).digest('hex')}"`);

    expect(fs.existsSync(path.join(bucketDir, '.meta/dropped.json'))).toBe(true);
    const sidecar = JSON.parse(fs.readFileSync(path.join(bucketDir, '.meta/dropped.json'), 'utf8'));
    expect(sidecar.etag).toBe(got?.etag);
  });

  test('head() also adopts a sidecar-less file', async () => {
    fs.writeFileSync(path.join(bucketDir, 'dropped'), TEXT.encode('abc'));
    const head = await store.head(BUCKET, 'dropped');
    expect(head?.size).toBe(3);
    expect(head?.contentType).toBe('application/octet-stream');
    expect(fs.existsSync(path.join(bucketDir, '.meta/dropped.json'))).toBe(true);
  });
});

describe('ranged get', () => {
  beforeEach(async () => {
    await store.put(BUCKET, 'k', TEXT.encode('0123456789'));
  });

  test('a closed range returns the slice and the TOTAL size', async () => {
    const got = await store.get(BUCKET, 'k', { range: { start: 2, end: 5 } });
    expect(new TextDecoder().decode(got?.bytes)).toBe('2345');
    expect(got?.size).toBe(10);
  });

  test('an open-ended range reads to the end', async () => {
    const got = await store.get(BUCKET, 'k', { range: { start: 7 } });
    expect(new TextDecoder().decode(got?.bytes)).toBe('789');
  });
});

test('get/head of a missing key is null', async () => {
  expect(await store.get(BUCKET, 'missing')).toBeNull();
  expect(await store.head(BUCKET, 'missing')).toBeNull();
});

describe('unknown bucket', () => {
  test('get/head/list degrade gracefully; delete is a no-op', async () => {
    expect(await store.get('no-such-bucket', 'k')).toBeNull();
    expect(await store.head('no-such-bucket', 'k')).toBeNull();
    expect(await store.list('no-such-bucket')).toEqual({ keys: [], isTruncated: false });
    await expect(store.delete('no-such-bucket', 'k')).resolves.toBeUndefined();
  });

  test('put throws — there is nowhere to write the bytes', async () => {
    await expect(store.put('no-such-bucket', 'k', TEXT.encode('x'))).rejects.toThrow();
  });
});

describe('bucket name validation', () => {
  test('a syntactically invalid bucket name is treated as unknown', async () => {
    expect(await store.get('UP', 'k')).toBeNull();
    expect(await store.get('ab', 'k')).toBeNull(); // too short
    await expect(store.put('UP', 'k', TEXT.encode('x'))).rejects.toThrow();
  });
});

describe('path-escape rejection', () => {
  const badKeys = [
    '../evil',
    'a/../../evil',
    '/etc/passwd',
    'a//b',
    'a/.meta/b',
    '.tmp/x',
    'a/.tmp',
  ];

  for (const key of badKeys) {
    test(`put rejects the key "${key}"`, async () => {
      await expect(store.put(BUCKET, key, TEXT.encode('x'))).rejects.toThrow();
    });

    test(`get rejects the key "${key}"`, async () => {
      await expect(store.get(BUCKET, key)).rejects.toThrow();
    });
  }

  test('no file ever lands outside the bucket dir for a rejected key', async () => {
    await expect(store.put(BUCKET, '../escaped', TEXT.encode('x'))).rejects.toThrow();
    expect(fs.existsSync(path.join(root, 'escaped'))).toBe(false);
  });
});

describe('list', () => {
  beforeEach(async () => {
    for (const k of ['s/a', 's/b', 's/c', 'other/d']) await store.put(BUCKET, k, TEXT.encode(k));
  });

  test('filters by prefix and sorts lexicographically', async () => {
    const res = await store.list(BUCKET, { prefix: 's/' });
    expect(res.keys).toEqual(['s/a', 's/b', 's/c']);
    expect(res.isTruncated).toBe(false);
    expect(res.nextContinuationToken).toBeUndefined();
  });

  test('maxKeys truncates and hands back the last key as the continuation token', async () => {
    const page1 = await store.list(BUCKET, { prefix: 's/', maxKeys: 2 });
    expect(page1.keys).toEqual(['s/a', 's/b']);
    expect(page1.isTruncated).toBe(true);
    const token = page1.nextContinuationToken;
    if (token === undefined) throw new Error('expected a continuation token');
    expect(token).toBe('s/b');

    const page2 = await store.list(BUCKET, { prefix: 's/', maxKeys: 2, continuationToken: token });
    expect(page2.keys).toEqual(['s/c']);
    expect(page2.isTruncated).toBe(false);
  });

  test('maxKeys defaults to DEFAULT_MAX_KEYS (1000), not merely "big enough for this fixture"', async () => {
    expect(DEFAULT_MAX_KEYS).toBe(1000);

    const implicit = await store.list(BUCKET, { prefix: 's/' });
    expect(implicit.keys).toEqual(['s/a', 's/b', 's/c']);
    expect(implicit.isTruncated).toBe(false);

    // Passing the constant explicitly must behave identically to omitting
    // it — proving the default really is DEFAULT_MAX_KEYS, not some other
    // value that merely happens to exceed this fixture's 3 keys.
    const explicit = await store.list(BUCKET, { prefix: 's/', maxKeys: DEFAULT_MAX_KEYS });
    expect(explicit).toEqual(implicit);
  });

  test('list never descends into .tmp or .meta', async () => {
    const res = await store.list(BUCKET, {});
    expect(res.keys.every((k) => !k.includes('.tmp') && !k.includes('.meta'))).toBe(true);
  });
});

describe('delete', () => {
  test('removes the object and its sidecar, and is idempotent for a missing key', async () => {
    await store.put(BUCKET, 'k', TEXT.encode('x'));
    await store.delete(BUCKET, 'k');
    expect(await store.head(BUCKET, 'k')).toBeNull();
    expect(fs.existsSync(path.join(bucketDir, '.meta/k.json'))).toBe(false);
    await expect(store.delete(BUCKET, 'k')).resolves.toBeUndefined();
  });

  test('prunes now-empty parent directories up to (not including) the bucket dir', async () => {
    await store.put(BUCKET, 'a/b/c/obj', TEXT.encode('x'));
    await store.delete(BUCKET, 'a/b/c/obj');

    expect(fs.existsSync(path.join(bucketDir, 'a'))).toBe(false);
    expect(fs.existsSync(bucketDir)).toBe(true);
    expect(fs.existsSync(path.join(bucketDir, '.meta/a'))).toBe(false);
    expect(fs.existsSync(path.join(bucketDir, '.meta'))).toBe(true);
  });

  test('does not prune a directory a sibling object still occupies', async () => {
    await store.put(BUCKET, 'a/one', TEXT.encode('x'));
    await store.put(BUCKET, 'a/two', TEXT.encode('y'));
    await store.delete(BUCKET, 'a/one');

    expect(fs.existsSync(path.join(bucketDir, 'a'))).toBe(true);
    expect(fs.existsSync(path.join(bucketDir, 'a/two'))).toBe(true);
  });
});

test('writes are temp-then-rename: a concurrent read never observes a partial object', async () => {
  const oldBytes = nodeRandomBytes(2_000_000);
  const newBytes = nodeRandomBytes(3_000_000);
  await store.put(BUCKET, 'big', oldBytes);

  const putDone = store.put(BUCKET, 'big', newBytes);
  const reads = await Promise.all(Array.from({ length: 25 }, () => store.get(BUCKET, 'big')));
  await putDone;

  for (const read of reads) {
    if (read === null) throw new Error('expected the object to exist');
    expect([oldBytes.byteLength, newBytes.byteLength]).toContain(read.bytes.byteLength);
  }

  const tmpDir = path.join(bucketDir, '.tmp');
  const leftovers = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [];
  expect(leftovers).toEqual([]);
});

function sha256Etag(bytes: Uint8Array): string {
  return `"${createHash('sha256').update(bytes).digest('hex')}"`;
}

describe('create', () => {
  test('a key under an existing object is an error, not an existing object', async () => {
    await store.put(BUCKET, 'a', TEXT.encode('file'));
    await expect(store.create(BUCKET, 'a/b', TEXT.encode('x'))).rejects.toThrow();
  });

  test('a key naming a directory of other objects is an error, not an existing object', async () => {
    await store.put(BUCKET, 'd/e', TEXT.encode('file'));
    await expect(store.create(BUCKET, 'd', TEXT.encode('x'))).rejects.toThrow();
  });

  test('a reader adopting a sidecar-less object never replaces the sidecar a writer put there meanwhile', async () => {
    fs.writeFileSync(path.join(bucketDir, 'k'), TEXT.encode('x'));
    const sidecar = path.join(bucketDir, '.meta', 'k.json');
    let missed: () => void = () => {};
    const sidecarMissed = new Promise<void>((resolve) => {
      missed = resolve;
    });
    let release: () => void = () => {};
    const writerDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Holds the reader after it finds no sidecar, until the writer's sidecar is in place.
    function holdOnMiss<F extends (file: string, ...rest: never[]) => Promise<unknown>>(
      original: F,
    ): F {
      return (async (file: string, ...rest: never[]) => {
        try {
          return await original(file, ...rest);
        } catch (err) {
          if (file === sidecar) {
            missed();
            await writerDone;
          }
          throw err;
        }
      }) as F;
    }
    const heldReadFile = holdOnMiss(fsp.readFile as never);
    const heldStat = holdOnMiss(fsp.stat as never);
    const spies = [
      spyOn(fsp, 'readFile').mockImplementation(heldReadFile),
      spyOn(fsp, 'stat').mockImplementation(heldStat),
    ];
    try {
      const reader = store.head(BUCKET, 'k');
      await sidecarMissed;
      await store.put(BUCKET, 'k', TEXT.encode('x'), { contentType: 'text/plain' });
      release();
      await reader;
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect((await store.head(BUCKET, 'k'))?.contentType).toBe('text/plain');
  });

  test('without hard links, a failed move leaves no empty file at the key', async () => {
    const target = path.join(bucketDir, 'k');
    const rename = fsp.rename;
    const spies = [
      spyOn(fsp, 'link').mockImplementation(async () => {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }),
      spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (to === target) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
        return rename(from, to);
      }),
    ];
    try {
      await expect(store.create(BUCKET, 'k', TEXT.encode('x'))).rejects.toThrow('i/o error');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(fs.existsSync(target)).toBe(false);
  });

  test('when the file a create collided with is deleted before it is checked, the create retries and wins', async () => {
    const target = path.join(bucketDir, 'k');
    await store.put(BUCKET, 'k', TEXT.encode('loser'));
    const lstat = fsp.lstat;
    let deleted = false;
    const spy = spyOn(fsp, 'lstat').mockImplementation((async (file: string) => {
      if (file === target && !deleted) {
        deleted = true;
        fs.rmSync(target);
        throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      }
      return lstat(file);
    }) as typeof fsp.lstat);
    try {
      expect(await store.create(BUCKET, 'k', TEXT.encode('winner'))).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('winner');
  });

  test('a create gives up after a bounded number of such retries', async () => {
    const target = path.join(bucketDir, 'k');
    await store.put(BUCKET, 'k', TEXT.encode('x'));
    const lstat = fsp.lstat;
    let checks = 0;
    const spy = spyOn(fsp, 'lstat').mockImplementation((async (file: string) => {
      if (file === target) {
        checks++;
        throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      }
      return lstat(file);
    }) as typeof fsp.lstat);
    try {
      await expect(store.create(BUCKET, 'k', TEXT.encode('y'))).rejects.toThrow('no such file');
    } finally {
      spy.mockRestore();
    }
    expect(checks).toBe(3);
  });

  test('without hard links, create still writes once and refuses an existing key', async () => {
    const link = spyOn(fsp, 'link').mockImplementation(async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    try {
      expect(await store.create(BUCKET, 'k', TEXT.encode('first'))).not.toBeNull();
      expect(await store.create(BUCKET, 'k', TEXT.encode('second'))).toBeNull();
      expect(new TextDecoder().decode((await store.get(BUCKET, 'k'))?.bytes)).toBe('first');
      expect(link).toHaveBeenCalled();
    } finally {
      link.mockRestore();
    }
    expect(fs.readdirSync(path.join(bucketDir, '.tmp'))).toEqual([]);
  });
});

test('a recomputed ETag is saved to the sidecar, so the next read does not write it again', async () => {
  await store.put(BUCKET, 'k', TEXT.encode('one'), { contentType: 'text/plain' });
  const file = path.join(bucketDir, 'k');
  fs.writeFileSync(file, TEXT.encode('two'));
  const old = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(file, old, old);

  expect((await store.head(BUCKET, 'k'))?.etag).toBe(sha256Etag(TEXT.encode('two')));
  const sidecar = JSON.parse(fs.readFileSync(path.join(bucketDir, '.meta', 'k.json'), 'utf8'));
  expect(sidecar).toEqual({
    contentType: 'text/plain',
    etag: sha256Etag(TEXT.encode('two')),
    size: 3,
    mtimeMs: fs.statSync(file).mtimeMs,
  });

  const rename = spyOn(fsp, 'rename');
  try {
    expect((await store.head(BUCKET, 'k'))?.etag).toBe(sha256Etag(TEXT.encode('two')));
    expect(rename).not.toHaveBeenCalled();
  } finally {
    rename.mockRestore();
  }
});

test('a repair never replaces the sidecar of a put that landed while the read was in progress', async () => {
  await store.put(BUCKET, 'k', TEXT.encode('one'), { contentType: 'text/plain' });
  const file = path.join(bucketDir, 'k');
  const sidecar = path.join(bucketDir, '.meta', 'k.json');
  fs.writeFileSync(file, TEXT.encode('two'));
  const old = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(file, old, old);

  const readFile = fsp.readFile;
  let putLanded = false;
  const spy = spyOn(fsp, 'readFile').mockImplementation((async (
    target: string,
    ...rest: never[]
  ) => {
    const result = await (readFile as (f: string, ...r: never[]) => Promise<unknown>)(
      target,
      ...rest,
    );
    if (target === sidecar && !putLanded) {
      putLanded = true;
      await store.put(BUCKET, 'k', TEXT.encode('three'), { contentType: 'image/png' });
    }
    return result;
  }) as typeof fsp.readFile);
  try {
    expect((await store.head(BUCKET, 'k'))?.etag).toBe(sha256Etag(TEXT.encode('two')));
  } finally {
    spy.mockRestore();
  }
  const after = await store.head(BUCKET, 'k');
  expect(after?.contentType).toBe('image/png');
  expect(after?.etag).toBe(sha256Etag(TEXT.encode('three')));
});

test('an object edited on disk after its sidecar was written reports the ETag of its new bytes', async () => {
  await store.put(BUCKET, 'k', TEXT.encode('one'), { contentType: 'text/plain' });
  const edited = TEXT.encode('two');
  const file = path.join(bucketDir, 'k');
  fs.writeFileSync(file, edited);
  const later = new Date(Date.now() + 10_000);
  fs.utimesSync(file, later, later);

  expect((await store.get(BUCKET, 'k'))?.etag).toBe(sha256Etag(edited));
  const head = await store.head(BUCKET, 'k');
  expect(head?.etag).toBe(sha256Etag(edited));
  expect(head?.contentType).toBe('text/plain');
});

describe('the ETag follows the object file, not the order writes landed in', () => {
  test("bytes written before another put's sidecar but moved in after it", async () => {
    const pending = path.join(root, 'pending');
    fs.writeFileSync(pending, TEXT.encode('aaaa'));
    await Bun.sleep(5);
    await store.put(BUCKET, 'k', TEXT.encode('bbbb'));
    fs.renameSync(pending, path.join(bucketDir, 'k'));
    expect((await store.head(BUCKET, 'k'))?.etag).toBe(sha256Etag(TEXT.encode('aaaa')));
  });

  test('a claimed empty file adopted by a reader before the bytes moved in', async () => {
    const pending = path.join(root, 'pending');
    fs.writeFileSync(pending, TEXT.encode('full'));
    await Bun.sleep(5);
    fs.writeFileSync(path.join(bucketDir, 'k'), '');
    expect((await store.head(BUCKET, 'k'))?.size).toBe(0);
    fs.renameSync(pending, path.join(bucketDir, 'k'));
    expect((await store.get(BUCKET, 'k'))?.etag).toBe(sha256Etag(TEXT.encode('full')));
  });

  test('a file copied in with an older mtime kept, as cp -p does', async () => {
    await store.put(BUCKET, 'k', TEXT.encode('one'));
    const file = path.join(bucketDir, 'k');
    fs.writeFileSync(file, TEXT.encode('two'));
    const old = new Date('2000-01-01T00:00:00Z');
    fs.utimesSync(file, old, old);
    expect((await store.head(BUCKET, 'k'))?.etag).toBe(sha256Etag(TEXT.encode('two')));
  });
});

test('a corrupt sidecar is replaced', async () => {
  await store.put(BUCKET, 'k', TEXT.encode('x'), { contentType: 'text/plain' });
  const sidecar = path.join(bucketDir, '.meta', 'k.json');
  fs.writeFileSync(sidecar, 'not json');
  expect((await store.head(BUCKET, 'k'))?.contentType).toBe('application/octet-stream');
  expect(JSON.parse(fs.readFileSync(sidecar, 'utf8')).etag).toBe(sha256Etag(TEXT.encode('x')));
});
