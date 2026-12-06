/**
 * Two Services written as commands, a database and a bucket, with no root module and no build step
 * of the app's own. `prisma deploy` creates the database and the bucket, runs the api's `release`
 * against them, runs each Service's `install` and `build` in its folder, and Compute runs its `start`. Each
 * Service reads both URLs from `API_URL` and `WEB_URL`, the database from `DATABASE_URL` and the
 * bucket from the `UPLOADS_` variables.
 */

import {
  bucket,
  prismaPostgres,
  service,
  simpleConfig,
} from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  composer: simpleConfig('services', {
    database: prismaPostgres(),
    uploads: bucket(),
    api: service({
      dir: './api',
      install: 'bun install',
      build: 'bun build src/server.ts --target=node --outdir dist',
      start: 'node dist/server.js',
      release: 'bun src/release.ts',
    }),
    web: service({
      dir: './web',
      install: 'bun install',
      build: 'bun build src/server.ts --target=node --outdir dist',
      start: 'node dist/server.js',
    }),
  }),
});
