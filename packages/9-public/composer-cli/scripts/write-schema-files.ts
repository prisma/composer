import { mkdir, writeFile } from 'node:fs/promises';
import { schemaDocuments } from '../src/schemas.ts';

const outDir = new URL('../dist/cli/', import.meta.url);
await mkdir(outDir, { recursive: true });
await Promise.all(
  schemaDocuments().map(([file, schema]) =>
    writeFile(new URL(file, outDir), `${JSON.stringify(schema, null, 2)}\n`),
  ),
);
