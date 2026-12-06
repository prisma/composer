/**
 * Two Services written as commands, with no root module and no build step of the app's own.
 * `prisma deploy` runs each Service's `install` and `build` in its folder and Compute runs its `start`.
 * Each Service reads both URLs from `API_URL` and `WEB_URL`.
 */

import { service, simpleConfig } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  composer: simpleConfig('services', {
    api: service({
      dir: './api',
      install: 'bun install',
      build: 'bun build src/server.ts --target=node --outdir dist',
      start: 'node dist/server.js',
    }),
    web: service({
      dir: './web',
      install: 'bun install',
      build: 'bun build src/server.ts --target=node --outdir dist',
      start: 'node dist/server.js',
    }),
  }),
});
