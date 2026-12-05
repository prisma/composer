import { baseConfig, defineConfig } from '@internal/tsdown-config';

const baseExports = baseConfig.exports;
if (typeof baseExports !== 'object' || baseExports === null) {
  throw new Error('@internal/tsdown-config: expected the base config to set `exports` options.');
}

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
    // A file beside control.mjs, not a package export: `simpleConfig()` resolves it from its own
    // file as the module its Services' boot wrappers are built from.
    'template-service': 'src/template-service.ts',
  },
  exports: { ...baseExports, exclude: [/^bin$/, /^template-service$/] },
});
