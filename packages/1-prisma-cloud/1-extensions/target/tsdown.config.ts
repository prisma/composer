import { defineConfig } from '@internal/tsdown-config';

// Library entries only — the cron module moved to @internal/cron (ADR-0028).
// The pure connection-resilience helpers (FT-5226) ship as the `./connection`
// subpath (object key `connection` mapping `pg-connection.ts`) so bun-runnable
// services (the storage store) reuse one implementation without pulling this
// package's heavy control barrel.
export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    control: 'src/exports/control.ts',
    'local-target': 'src/exports/local-target.ts',
    orm: 'src/exports/orm.ts',
    testing: 'src/exports/testing.ts',
    connection: 'src/exports/pg-connection.ts',
    // `config()` resolves `./template-service.mjs` beside its own file, so it shares this pass.
    'template-service': 'src/exports/template-service.ts',
  },
  // The control entry loads the local target from the public package at run time. Once that
  // package is built, the bundler can resolve the import and would inline the previous build.
  external: [/^@prisma\/composer-prisma-cloud(\/|$)/],
});
