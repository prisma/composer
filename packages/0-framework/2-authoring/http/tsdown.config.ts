import { defineConfig } from '@internal/tsdown-config';

export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    // First-party only: the root barrel, which `@prisma/composer/http` publishes, does not re-export it.
    'connection-key': 'src/exports/connection-key.ts',
  },
});
