import { defineConfig } from '@internal/tsdown-config';

export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    'contract-tests': 'src/exports/contract-tests.ts',
  },
  deps: { neverBundle: [/^bun:/] },
});
