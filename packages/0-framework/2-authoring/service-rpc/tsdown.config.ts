import { defineConfig } from '@internal/tsdown-config';

// `compose-fetch` and `service-key` are first-party-only subpaths (the
// `@internal/prisma-cloud/connection` shape): the root barrel does not
// re-export them, so they never reach `@prisma/composer/service-rpc` and never
// ship on the published API.
export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    'compose-fetch': 'src/exports/compose-fetch.ts',
    'service-key': 'src/exports/service-key.ts',
  },
});
