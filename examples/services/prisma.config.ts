/**
 * Two Services written as commands, with no root module and no build step of the app's own.
 * `prisma deploy` runs each Service's `build` in its folder and Compute runs its `start` with
 * Node.js. Each Service reads both URLs from `API_URL` and `WEB_URL`.
 */

import { service, simpleConfig } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  composer: simpleConfig('services', {
    api: service({
      dir: './api',
      build: 'bun build src/server.ts --target=node --outdir dist',
      start: 'node dist/server.js',
    }),
    web: service({
      dir: './web',
      build: 'bun build src/server.ts --target=node --outdir dist',
      start: 'node dist/server.js',
    }),
  }),
});
