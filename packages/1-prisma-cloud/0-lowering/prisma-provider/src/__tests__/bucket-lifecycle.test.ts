import { expect, test } from 'bun:test';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import * as Prisma from '../exports/index.ts';
import { data, fakeManagementApi, page } from '../testing/fake-management-api.ts';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';

// Alchemy tests these two resources only against the live platform, so these
// tests are ours.

const CREATED_AT = '2026-12-01T00:00:00.000Z';

interface FakeBucket {
  readonly id: string;
  name: string;
  readonly projectId: string;
  branchId: string;
  logicalId: string | null;
}
interface FakeKey {
  readonly id: string;
  readonly bucketId: string;
  readonly name: string;
  readonly role: string;
}

const ref = (collection: string, id: string) => ({
  id,
  url: `https://api.prisma.test/v1/${collection}/${id}`,
  name: id,
});

const bucketBody = (bucket: FakeBucket) => ({
  ...ref('buckets', bucket.id),
  type: 'bucket',
  name: bucket.name,
  project: ref('projects', bucket.projectId),
  branchId: bucket.branchId,
  createdAt: CREATED_AT,
  logicalId: bucket.logicalId,
});

const keyBody = (key: FakeKey) => ({
  id: key.id,
  type: 'bucket-key',
  name: key.name,
  role: key.role,
  createdAt: CREATED_AT,
});

const gone = () =>
  Response.json({ error: { code: 'not_found', message: 'gone' } }, { status: 404 });

function platform() {
  const buckets = new Map<string, FakeBucket>();
  const keys = new Map<string, FakeKey>();
  const writes: string[] = [];
  let created = 0;

  const respond = (method: string, url: URL, body: Record<string, string | null>): Response => {
    const [, , collection, id, child, childId] = url.pathname.split('/');
    if (method !== 'GET') writes.push(`${method} ${url.pathname}`);

    if (collection === 'projects' && child === 'branches') {
      return page([
        {
          ...ref('branches', `${id}-main`),
          type: 'branch',
          gitName: 'main',
          isDefault: true,
          role: 'production',
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
          project: ref('projects', String(id)),
        },
      ]);
    }
    if (collection !== 'buckets') {
      return Response.json({ error: { code: 'unhandled', message: url.href } }, { status: 400 });
    }

    if (id === undefined) {
      if (method === 'GET') {
        const matches = (name: 'projectId' | 'branchId' | 'logicalId', bucket: FakeBucket) =>
          !url.searchParams.has(name) || url.searchParams.get(name) === bucket[name];
        return page(
          [...buckets.values()]
            .filter((bucket) => matches('projectId', bucket))
            .filter((bucket) => matches('branchId', bucket))
            .filter((bucket) => matches('logicalId', bucket))
            .map(bucketBody),
        );
      }
      const bucket: FakeBucket = {
        id: `bkt_${++created}`,
        name: body['name'] ?? 'generated',
        projectId: String(body['projectId']),
        branchId: body['branchId'] ?? `${body['projectId']}-main`,
        logicalId: body['logicalId'] ?? null,
      };
      buckets.set(bucket.id, bucket);
      return data(bucketBody(bucket));
    }

    const bucket = buckets.get(id);
    if (bucket === undefined) return gone();
    if (child === 'keys') {
      const ofBucket = [...keys.values()].filter((key) => key.bucketId === id);
      if (method === 'GET') return page(ofBucket.map(keyBody));
      if (method === 'DELETE') {
        return keys.delete(String(childId)) ? new Response(null, { status: 204 }) : gone();
      }
      const key: FakeKey = {
        id: `key_${++created}`,
        bucketId: id,
        name: String(body['name']),
        role: String(body['role']),
      };
      keys.set(key.id, key);
      return data({
        ...keyBody(key),
        accessKeyId: `access-${key.id}`,
        secretAccessKey: `secret-${key.id}`,
        endpoint: 'https://s3.prisma.test',
        bucketName: `provider-${id}`,
      });
    }
    if (method === 'PATCH') {
      bucket.name = body['displayName'] ?? bucket.name;
      bucket.branchId = body['branchId'] ?? bucket.branchId;
      if (body['logicalId'] !== undefined) bucket.logicalId = body['logicalId'];
    }
    if (method === 'DELETE') {
      buckets.delete(id);
      for (const key of keys.values()) if (key.bucketId === id) keys.delete(key.id);
      return new Response(null, { status: 204 });
    }
    return data(bucketBody(bucket));
  };

  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() =>
      respond(
        method,
        new URL(path, 'https://api.prisma.test'),
        typeof body === 'object' ? { ...body } : {},
      ),
    ),
  );
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([Prisma.Bucket, Prisma.BucketAccessKey]),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(Prisma.BucketProvider(), Prisma.BucketAccessKeyProvider())),
    Layer.provideMerge(api),
  );
  return { buckets, keys, writes, providers };
}

const uploads = (props: Partial<Prisma.BucketProps> = {}) =>
  Prisma.Bucket('uploads', { project: 'proj_1', name: 'uploads', ...props });

test('a bucket is created, renamed in place, and deleted', async () => {
  const cloud = platform();
  const stack = scratchStack(cloud, 'bucket');

  const created = await runScratch(stack.deploy(uploads()));
  expect(created).toMatchObject({ name: 'uploads', projectId: 'proj_1', logicalId: 'uploads' });

  cloud.writes.length = 0;
  const renamed = await runScratch(stack.deploy(uploads({ name: 'files' })));
  expect(renamed).toMatchObject({ bucketId: created.bucketId, name: 'files' });
  expect(cloud.writes).toEqual([`PATCH /v1/buckets/${created.bucketId}`]);

  await runScratch(stack.destroy());
  expect(cloud.buckets.size).toBe(0);
});

test('a changed logical ID is cleared before the new one is set', async () => {
  const cloud = platform();
  const stack = scratchStack(cloud, 'bucket-logical-id');
  const created = await runScratch(stack.deploy(uploads()));

  cloud.writes.length = 0;
  const changed = await runScratch(stack.deploy(uploads({ logicalId: 'files' })));

  expect(changed).toMatchObject({ bucketId: created.bucketId, logicalId: 'files' });
  expect(cloud.writes).toEqual([
    `PATCH /v1/buckets/${created.bucketId}`,
    `PATCH /v1/buckets/${created.bucketId}`,
  ]);
});

test('a bucket moved to another project is replaced', async () => {
  const cloud = platform();
  const stack = scratchStack(cloud, 'bucket-project');
  const first = await runScratch(stack.deploy(uploads()));
  const second = await runScratch(stack.deploy(uploads({ project: 'proj_2' })));

  expect(second.bucketId).not.toBe(first.bucketId);
  expect([...cloud.buckets.values()].map((bucket) => bucket.projectId)).toEqual(['proj_2']);
});

test('after lost state, a deploy takes the bucket back only with adoption on', async () => {
  const cloud = platform();
  const first = await runScratch(scratchStack(cloud, 'bucket-lost').deploy(uploads()));

  await expect(runScratch(scratchStack(cloud, 'bucket-lost').deploy(uploads()))).rejects.toThrow(
    'Cannot adopt resource',
  );

  const adopting = scratchStack({ ...cloud, adopt: true }, 'bucket-lost');
  expect(await runScratch(adopting.deploy(uploads()))).toMatchObject({
    bucketId: first.bucketId,
  });
  expect(cloud.buckets.size).toBe(1);
});

const uploadsWithKey = (role: Prisma.BucketAccessKeyProps['role']) =>
  Effect.gen(function* () {
    const bucket = yield* uploads();
    return yield* Prisma.BucketAccessKey('key', { bucket, role });
  });

test('an access key keeps its secret across deploys, and a role change replaces it', async () => {
  const cloud = platform();
  const stack = scratchStack(cloud, 'bucket-key');

  const first = await runScratch(stack.deploy(uploadsWithKey('read')));
  expect(Redacted.value(first.secretAccessKey)).toBe(`secret-${first.bucketAccessKeyId}`);

  cloud.writes.length = 0;
  const unchanged = await runScratch(stack.deploy(uploadsWithKey('read')));
  expect(Redacted.value(unchanged.secretAccessKey)).toBe(Redacted.value(first.secretAccessKey));
  expect(cloud.writes).toEqual([]);

  const replaced = await runScratch(stack.deploy(uploadsWithKey('read_write')));
  expect(replaced.bucketAccessKeyId).not.toBe(first.bucketAccessKeyId);
  expect([...cloud.keys.values()].map((key) => key.role)).toEqual(['read_write']);

  await runScratch(stack.destroy());
  expect(cloud.keys.size).toBe(0);
});

test('a bucket deleted outside the deploy stays gone until its stack is destroyed and deployed again', async () => {
  const cloud = platform();
  const stack = scratchStack(cloud, 'bucket-deleted-outside');
  const created = await runScratch(stack.deploy(uploads()));

  cloud.buckets.clear();
  cloud.writes.length = 0;
  const redeployed = await runScratch(stack.deploy(uploads()));

  expect(redeployed.bucketId).toBe(created.bucketId);
  expect(cloud.writes).toEqual([]);
  expect(cloud.buckets.size).toBe(0);

  await runScratch(stack.destroy());
  await runScratch(stack.deploy(uploads()));
  expect(cloud.writes).toEqual(['POST /v1/buckets']);
});
