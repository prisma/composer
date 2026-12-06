/**
 * Two Services written as commands, a database, a bucket and a declared variable, with no root
 * module and no build step of the app's own. `prisma deploy` creates the database and the bucket,
 * migrates the database with Prisma ORM 8 to the ref of its environment, runs each Service's
 * `install` and `build` in its folder, and Compute runs its `start`. Each Service reads both URLs
 * from `API_URL` and `WEB_URL`, the database from `DATABASE_URL`, the bucket from the `UPLOADS_`
 * variables and `GREETING`, whose value is set on the platform.
 */

import { resolve } from '@prisma/composer';
import {
  bucket,
  prismaPostgres,
  service,
  simpleConfig,
  variable,
} from '@prisma/composer-prisma-cloud/control';
import { defineConfig as orm, postgres17, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  composer: simpleConfig('services', ({ environment }) => ({
    database: prismaPostgres({
      // Under prisma dev the environment is `dev`, and the database moves to the contract this
      // commit emits; every other environment moves to the ref it is named after.
      migrate: resolve(
        [environment.name],
        ([name]) =>
          `bun ../../node_modules/.bin/prisma db migrate --to ${name === 'dev' ? '@contract' : name === 'production' ? 'production' : 'preview'} --db "$DATABASE_URL"`,
      ),
    }),
    uploads: bucket(),
    greeting: variable({ name: 'GREETING' }),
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
  })),
  orm: orm({
    contract: {
      path: './contract.prisma',
      requiredCapabilities: [...postgres17, ...postgresDriver],
    },
  }),
});
