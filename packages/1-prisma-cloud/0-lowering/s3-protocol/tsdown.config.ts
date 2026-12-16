import { defineConfig } from '@internal/tsdown-config';

export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    testing: 'src/exports/testing.ts',
  },
  deps: { neverBundle: [/^bun:/] },
});
