import { beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { ObjectStore } from '../store.ts';

export interface ObjectStoreContractSubject {
  readonly bucket: string;
  /** Two stores over the same objects. For a store that holds connections, each has its own. */
  readonly stores: readonly [ObjectStore, ObjectStore];
}

const TEXT = new TextEncoder();
const DECODER = new TextDecoder();

/**
 * The behaviour every `ObjectStore` shares beyond plain reads and writes:
 * `create` is atomic, and results carry `lastModified`. `setup` runs once;
 * each test uses its own keys. `skip` is for a store whose backing is not
 * available on this machine.
 */
export function describeObjectStoreContract(
  name: string,
  setup: () => ObjectStoreContractSubject | Promise<ObjectStoreContractSubject>,
  options: { readonly skip?: boolean } = {},
): void {
  const suite = options.skip ? describe.skip : describe;
  suite(`ObjectStore contract: ${name}`, () => {
    let subject: ObjectStoreContractSubject;
    let key: string;

    beforeAll(async () => {
      subject = await setup();
    });

    function fresh(): string {
      key = `contract/${randomUUID()}`;
      return key;
    }

    test('of concurrent creates for one key across both stores, exactly one writes', async () => {
      const { bucket, stores } = subject;
      const [even, odd] = stores;
      fresh();
      const bodies = Array.from({ length: 20 }, (_, i) => `writer ${i}`);
      const results = await Promise.all(
        bodies.map((body, i) => (i % 2 === 0 ? even : odd).create(bucket, key, TEXT.encode(body))),
      );
      const winners = bodies.filter((_, i) => results[i] !== null);
      expect(winners).toHaveLength(1);
      for (const store of stores) {
        const stored = await store.get(bucket, key);
        expect(DECODER.decode(stored?.bytes)).toBe(winners[0] ?? '');
      }
    });

    test('a refused create leaves the object and its metadata unchanged', async () => {
      const [store] = subject.stores;
      const { bucket } = subject;
      fresh();
      const first = await store.put(bucket, key, TEXT.encode('first'), {
        contentType: 'text/plain',
      });
      const before = await store.head(bucket, key);
      expect(await store.create(bucket, key, TEXT.encode('second'))).toBeNull();
      const stored = await store.get(bucket, key);
      expect(DECODER.decode(stored?.bytes)).toBe('first');
      expect(stored?.etag).toBe(first.etag);
      expect(stored?.contentType).toBe('text/plain');
      expect(stored?.lastModified.getTime()).toBe(before?.lastModified.getTime());
    });

    test('a create returns the ETag later reads report', async () => {
      const [store] = subject.stores;
      fresh();
      const created = await store.create(subject.bucket, key, TEXT.encode('x'));
      expect(created).not.toBeNull();
      expect((await store.head(subject.bucket, key))?.etag).toBe(created?.etag);
    });

    test('get, ranged get and head report the same lastModified', async () => {
      const [store] = subject.stores;
      const { bucket } = subject;
      fresh();
      const startedAt = Date.now();
      await store.put(bucket, key, TEXT.encode('0123456789'));
      const head = await store.head(bucket, key);
      const whole = await store.get(bucket, key);
      const ranged = await store.get(bucket, key, { range: { start: 2, end: 4 } });
      expect(head?.lastModified).toBeInstanceOf(Date);
      expect(Math.abs((head?.lastModified.getTime() ?? 0) - startedAt)).toBeLessThan(60_000);
      expect(whole?.lastModified.getTime()).toBe(head?.lastModified.getTime());
      expect(ranged?.lastModified.getTime()).toBe(head?.lastModified.getTime());
    });

    test('an overwrite moves lastModified forward', async () => {
      const [store] = subject.stores;
      const { bucket } = subject;
      fresh();
      await store.put(bucket, key, TEXT.encode('a'));
      const first = await store.head(bucket, key);
      await Bun.sleep(20);
      await store.put(bucket, key, TEXT.encode('b'));
      const second = await store.head(bucket, key);
      expect(second?.lastModified.getTime()).toBeGreaterThan(first?.lastModified.getTime() ?? 0);
    });
  });
}
