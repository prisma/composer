/**
 * Conditional requests, as hosted Prisma buckets document them: `PutObject`
 * with `If-None-Match: *` creates only when the key is free, and `GetObject` /
 * `HeadObject` honor `If-Match`, `If-None-Match`, `If-Modified-Since` and
 * `If-Unmodified-Since`. Driven by a real `@aws-sdk/client-s3` against both
 * stores, plus the atomicity of `create` against each store directly.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { fsStore } from '../fs-store.ts';
import { createS3Handler } from '../handler.ts';
import { MemoryObjectStore } from '../memory-store.ts';
import type { ObjectStore } from '../store.ts';

const CREDENTIALS = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secretkey123' };
const BUCKET = 'bucket';
const TEXT = new TextEncoder();
const PAST = new Date('2000-01-01T00:00:00Z');
const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1000);

let root: string;
let bucketDir: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-s3-conditional-'));
  bucketDir = path.join(root, 'bucket');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const stores: ReadonlyArray<readonly [string, () => ObjectStore]> = [
  ['memory store', () => new MemoryObjectStore()],
  [
    'fs store',
    () => {
      fs.rmSync(bucketDir, { recursive: true, force: true });
      fs.mkdirSync(bucketDir, { recursive: true });
      return fsStore((name) => (name === BUCKET ? bucketDir : undefined));
    },
  ],
];

function statusOf(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}

async function rejectionStatus(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
  } catch (err) {
    return statusOf(err);
  }
  throw new Error('expected the request to fail');
}

describe.each(stores)('through the handler, %s', (_name, makeStore) => {
  let server: ReturnType<typeof Bun.serve>;
  let client: S3Client;
  let store: ObjectStore;
  let etag: string;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: (req) => createS3Handler({ store, credentials: CREDENTIALS })(req),
    });
    client = new S3Client({
      region: 'auto',
      endpoint: `http://127.0.0.1:${server.port}`,
      forcePathStyle: true,
      credentials: CREDENTIALS,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 1,
    });
  });

  beforeEach(async () => {
    store = makeStore();
    const put = await client.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: 'obj', Body: TEXT.encode('original') }),
    );
    etag = put.ETag ?? '';
  });

  afterAll(() => {
    server.stop(true);
  });

  async function read(key: string): Promise<string> {
    const got = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    return (await got.Body?.transformToString()) ?? '';
  }

  describe('PutObject with If-None-Match: *', () => {
    test('creates the object when the key is free', async () => {
      const put = await client.send(
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: 'fresh',
          Body: TEXT.encode('new'),
          IfNoneMatch: '*',
        }),
      );
      expect(put.$metadata.httpStatusCode).toBe(200);
      expect(await read('fresh')).toBe('new');
    });

    test('fails with 412 PreconditionFailed when the key exists, leaving the object unchanged', async () => {
      const attempt = client.send(
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: 'obj',
          Body: TEXT.encode('replacement'),
          IfNoneMatch: '*',
        }),
      );
      await expect(attempt).rejects.toMatchObject({
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      });
      expect(await read('obj')).toBe('original');
    });

    test('an unconditional put still overwrites', async () => {
      await client.send(
        new PutObjectCommand({ Bucket: BUCKET, Key: 'obj', Body: TEXT.encode('replacement') }),
      );
      expect(await read('obj')).toBe('replacement');
    });
  });

  describe('GetObject', () => {
    test('sends Last-Modified', async () => {
      const got = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: 'obj' }));
      expect(got.LastModified).toBeInstanceOf(Date);
      expect(Math.abs((got.LastModified?.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    });

    test('If-Match with the current ETag serves the object', async () => {
      const got = await client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfMatch: etag }),
      );
      expect(await got.Body?.transformToString()).toBe('original');
    });

    test('If-Match with a list naming the current ETag serves the object', async () => {
      const got = await client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfMatch: `"other", ${etag}` }),
      );
      expect(got.$metadata.httpStatusCode).toBe(200);
    });

    test('If-Match: * serves any existing object', async () => {
      const got = await client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfMatch: '*' }),
      );
      expect(got.$metadata.httpStatusCode).toBe(200);
    });

    test('If-Match with another ETag fails with 412', async () => {
      const attempt = client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfMatch: '"other"' }),
      );
      await expect(attempt).rejects.toMatchObject({
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      });
    });

    test('If-None-Match with another ETag serves the object', async () => {
      const got = await client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfNoneMatch: '"other"' }),
      );
      expect(got.$metadata.httpStatusCode).toBe(200);
    });

    test('If-None-Match with the current ETag answers 304', async () => {
      const attempt = client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfNoneMatch: etag }),
      );
      expect(await rejectionStatus(attempt)).toBe(304);
    });

    test('If-None-Match: * answers 304 for an existing object', async () => {
      const attempt = client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfNoneMatch: '*' }),
      );
      expect(await rejectionStatus(attempt)).toBe(304);
    });

    test('a 304 carries the ETag and Last-Modified and no body', async () => {
      const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: BUCKET, Key: 'obj' }));
      const res = await fetch(url, { headers: { 'if-none-match': etag } });
      expect(res.status).toBe(304);
      expect(res.headers.get('etag')).toBe(etag);
      expect(res.headers.get('last-modified')).not.toBeNull();
      expect(await res.text()).toBe('');
    });

    test('If-Modified-Since before the last change serves the object', async () => {
      const got = await client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfModifiedSince: PAST }),
      );
      expect(got.$metadata.httpStatusCode).toBe(200);
    });

    test('If-Modified-Since after the last change answers 304', async () => {
      const attempt = client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfModifiedSince: FUTURE }),
      );
      expect(await rejectionStatus(attempt)).toBe(304);
    });

    test('If-Unmodified-Since after the last change serves the object', async () => {
      const got = await client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfUnmodifiedSince: FUTURE }),
      );
      expect(got.$metadata.httpStatusCode).toBe(200);
    });

    test('If-Unmodified-Since before the last change fails with 412', async () => {
      const attempt = client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'obj', IfUnmodifiedSince: PAST }),
      );
      expect(await rejectionStatus(attempt)).toBe(412);
    });

    test('a passing If-Match overrides a failing If-Unmodified-Since', async () => {
      const got = await client.send(
        new GetObjectCommand({
          Bucket: BUCKET,
          Key: 'obj',
          IfMatch: etag,
          IfUnmodifiedSince: PAST,
        }),
      );
      expect(got.$metadata.httpStatusCode).toBe(200);
    });

    test('a non-matching If-None-Match overrides an If-Modified-Since that would answer 304', async () => {
      const got = await client.send(
        new GetObjectCommand({
          Bucket: BUCKET,
          Key: 'obj',
          IfNoneMatch: '"other"',
          IfModifiedSince: FUTURE,
        }),
      );
      expect(got.$metadata.httpStatusCode).toBe(200);
    });

    test('a failing If-Match answers 412 even when If-None-Match would answer 304', async () => {
      const attempt = client.send(
        new GetObjectCommand({
          Bucket: BUCKET,
          Key: 'obj',
          IfMatch: '"other"',
          IfNoneMatch: etag,
        }),
      );
      expect(await rejectionStatus(attempt)).toBe(412);
    });

    test('a missing key is still 404 under a condition', async () => {
      const attempt = client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'missing', IfMatch: '*' }),
      );
      expect(await rejectionStatus(attempt)).toBe(404);
    });
  });

  describe('HeadObject', () => {
    test('sends Last-Modified', async () => {
      const head = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: 'obj' }));
      expect(head.LastModified).toBeInstanceOf(Date);
    });

    test('If-Match with another ETag fails with 412', async () => {
      const attempt = client.send(
        new HeadObjectCommand({ Bucket: BUCKET, Key: 'obj', IfMatch: '"other"' }),
      );
      expect(await rejectionStatus(attempt)).toBe(412);
    });

    test('If-None-Match with the current ETag answers 304', async () => {
      const attempt = client.send(
        new HeadObjectCommand({ Bucket: BUCKET, Key: 'obj', IfNoneMatch: etag }),
      );
      expect(await rejectionStatus(attempt)).toBe(304);
    });

    test('If-Modified-Since after the last change answers 304', async () => {
      const attempt = client.send(
        new HeadObjectCommand({ Bucket: BUCKET, Key: 'obj', IfModifiedSince: FUTURE }),
      );
      expect(await rejectionStatus(attempt)).toBe(304);
    });

    test('If-Unmodified-Since before the last change fails with 412', async () => {
      const attempt = client.send(
        new HeadObjectCommand({ Bucket: BUCKET, Key: 'obj', IfUnmodifiedSince: PAST }),
      );
      expect(await rejectionStatus(attempt)).toBe(412);
    });

    test('passing conditions answer 200', async () => {
      const head = await client.send(
        new HeadObjectCommand({
          Bucket: BUCKET,
          Key: 'obj',
          IfMatch: etag,
          IfModifiedSince: PAST,
        }),
      );
      expect(head.$metadata.httpStatusCode).toBe(200);
    });
  });

  test('of concurrent conditional creates for one key, exactly one succeeds', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `writer ${i}`);
    const results = await Promise.allSettled(
      bodies.map((body) =>
        client.send(
          new PutObjectCommand({
            Bucket: BUCKET,
            Key: 'race',
            Body: TEXT.encode(body),
            IfNoneMatch: '*',
          }),
        ),
      ),
    );
    const winners = results.flatMap((r, i) => (r.status === 'fulfilled' ? [bodies[i]] : []));
    expect(winners).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(statusOf(r.reason)).toBe(412);
    }
    expect(await read('race')).toBe(winners[0] ?? '');
  });
});

describe.each(stores)('create on the %s directly', (_name, makeStore) => {
  test('of concurrent creates for one key, exactly one writes', async () => {
    const store = makeStore();
    const bodies = Array.from({ length: 50 }, (_, i) => `writer ${i}`);
    const results = await Promise.all(
      bodies.map((body) => store.create(BUCKET, 'k', TEXT.encode(body))),
    );
    const winners = results.flatMap((r, i) => (r === null ? [] : [bodies[i]]));
    expect(winners).toHaveLength(1);
    const stored = await store.get(BUCKET, 'k');
    expect(new TextDecoder().decode(stored?.bytes)).toBe(winners[0] ?? '');
  });

  test('a refused create leaves the object and its metadata unchanged', async () => {
    const store = makeStore();
    const first = await store.put(BUCKET, 'k', TEXT.encode('first'), { contentType: 'text/plain' });
    expect(await store.create(BUCKET, 'k', TEXT.encode('second'))).toBeNull();
    const stored = await store.get(BUCKET, 'k');
    expect(new TextDecoder().decode(stored?.bytes)).toBe('first');
    expect(stored?.etag).toBe(first.etag);
    expect(stored?.contentType).toBe('text/plain');
  });
});
