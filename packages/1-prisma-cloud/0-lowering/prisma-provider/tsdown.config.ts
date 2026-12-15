import { defineConfig } from '@internal/tsdown-config';

export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    'scratch-stack': 'src/exports/scratch-stack.ts',
  },
});
