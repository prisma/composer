import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const distDir = path.join(import.meta.dir, '..', 'dist');

test('every entry shares one copy of the Prisma resources, which Alchemy finds by resource type', () => {
  const copies = fs
    .readdirSync(distDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.mjs'))
    .filter((file) =>
      fs
        .readFileSync(path.join(distDir, file), 'utf8')
        .includes('"alchemy/Prisma.Deployment/triggers/v1"'),
    );
  expect(copies).toHaveLength(1);
});
