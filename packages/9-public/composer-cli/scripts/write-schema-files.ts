// Writes the JSON Schemas of the commands' results and of the deploy report
// into dist/cli/, after tsdown has emptied and filled dist/. The family never
// imports src/schemas.ts, so arktype stays out of what `prisma` loads.
import { mkdir, writeFile } from 'node:fs/promises';
import { SCHEMA_FILES } from '../src/schemas.ts';

const outDir = new URL('../dist/cli/', import.meta.url);
await mkdir(outDir, { recursive: true });
await Promise.all(
  Object.entries(SCHEMA_FILES).map(([file, schema]) =>
    writeFile(new URL(file, outDir), `${JSON.stringify(schema.toJsonSchema(), null, 2)}\n`),
  ),
);
