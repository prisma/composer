// Copies the JavaScript and the licence of the installed `esbuild` to `dist/esbuild`, unchanged.
// tsdown.config.ts says why they ship.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const manifestPath = createRequire(import.meta.url).resolve('esbuild/package.json');
const source = path.dirname(manifestPath);
const target = path.join(import.meta.dirname, '../dist/esbuild');
mkdirSync(path.join(target, 'lib'), { recursive: true });
for (const file of ['lib/main.js', 'LICENSE.md']) {
  copyFileSync(path.join(source, file), path.join(target, file));
}
// `name` and `version` let a vulnerability scanner recognize the copy.
const { name, version, license } = JSON.parse(readFileSync(manifestPath, 'utf8'));
const manifest = { name, version, license, type: 'commonjs', main: 'lib/main.js' };
writeFileSync(path.join(target, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
