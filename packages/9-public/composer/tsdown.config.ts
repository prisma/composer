import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { baseConfig } from '@internal/tsdown-config';
import { defineConfig } from 'tsdown';

async function copyEsbuild(): Promise<void> {
  const manifestPath = createRequire(import.meta.url).resolve('esbuild/package.json');
  const source = path.dirname(manifestPath);
  const { name, version, license } = JSON.parse(await readFile(manifestPath, 'utf8'));
  const target = path.join(import.meta.dirname, 'dist', 'esbuild');
  await mkdir(path.join(target, 'lib'), { recursive: true });
  await copyFile(path.join(source, 'lib', 'main.js'), path.join(target, 'lib', 'main.js'));
  await copyFile(path.join(source, 'LICENSE.md'), path.join(target, 'LICENSE.md'));
  // `name` and `version` let a vulnerability scanner recognize the copy.
  const manifest = { name, version, license, type: 'commonjs', main: 'lib/main.js' };
  await writeFile(path.join(target, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

// Thin re-export entries over the @internal/* packages' built dist; the
// @internal scope is inlined so the published tarball is self-contained
// (ADR-0028) — external npm deps stay imports. `exports` is hand-maintained
// in package.json, so exports:false. The command family lives in
// @prisma/composer-cli, which is also the only
// package with an `@prisma/cli-engine` relationship — this library must not
// import the engine at all (scripts/check-cli-engine-pin.mjs asserts the
// packed dist is engine-free).
export default defineConfig({
  ...baseConfig,
  entry: {
    index: 'src/exports/index.ts',
    config: 'src/exports/config.ts',
    'internal-converge': 'src/exports/internal-converge.ts',
    'internal-converge-contract': 'src/exports/internal-converge-contract.ts',
    control: 'src/exports/control.ts',
    'dev-converge-worker': 'src/exports/dev-converge-worker.ts',
    deploy: 'src/exports/deploy.ts',
    'local-target': 'src/exports/local-target.ts',
    testing: 'src/exports/testing.ts',
    casts: 'src/exports/casts.ts',
    assertions: 'src/exports/assertions.ts',
    arktype: 'src/exports/arktype.ts',
    zod: 'src/exports/zod.ts',
    'service-rpc': 'src/exports/service-rpc.ts',
    http: 'src/exports/http.ts',
    node: 'src/exports/node.ts',
    'node-control': 'src/exports/node-control.ts',
    nextjs: 'src/exports/nextjs.ts',
    'nextjs-control': 'src/exports/nextjs-control.ts',
  },
  exports: false,
  clean: true,
  skipNodeModulesBundle: false,
  // esbuild refuses to run bundled into another file, so its `lib/main.js` ships as it is, in
  // `dist/esbuild`, and the chunks beside it import it by path. The `esbuild` package itself is
  // no dependency: it runs a script on install, which pnpm stops at. The packages with its
  // program (`@esbuild/*`) run none, and `lib/main.js` finds them by itself.
  hooks: { 'build:done': copyEsbuild },
  outputOptions: { paths: { esbuild: './esbuild/lib/main.js' } },
  // `@prisma/cli-engine` is external even though this library declares no
  // engine relationship: the workspace has the engine installed (for
  // @prisma/composer-cli), so without this entry an accidental engine import
  // in a library entry would be INLINED — a private engine copy shipping
  // silently inside the library tarball, with no surviving specifier for
  // check-cli-engine-pin.mjs's engine-free scan to catch. External, the
  // accidental import survives as a bare specifier and that scan fails
  // loudly. A pattern, not the string: a string external matches only the
  // exact specifier, and a subpath import like `@prisma/cli-engine/protocol`
  // would still be inlined (verified).
  external: ['esbuild', /^@prisma\/cli-engine(\/|$)/],
  noExternal: [/^@internal\//],
});
