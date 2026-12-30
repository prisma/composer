import { defineConfig } from '@internal/tsdown-config';

export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    'boot-wrapper': 'src/exports/boot-wrapper.ts',
  },
});
