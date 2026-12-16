import { afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describeObjectStoreContract } from '../contract-tests/object-store-contract.ts';
import { fsStore } from '../fs-store.ts';
import { MemoryObjectStore } from '../memory-store.ts';

const BUCKET = 'bucket';

describeObjectStoreContract('memory store', () => {
  const store = new MemoryObjectStore();
  return { bucket: BUCKET, stores: [store, store] };
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-s3-contract-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describeObjectStoreContract('fs store', () => {
  const resolve = (name: string) => (name === BUCKET ? root : undefined);
  return { bucket: BUCKET, stores: [fsStore(resolve), fsStore(resolve)] };
});
