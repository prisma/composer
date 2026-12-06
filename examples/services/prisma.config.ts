/** Two Services, a database migrated by Prisma ORM 8, a bucket and a declared variable, deployed with no build step of the app's own. */

import { resolve } from '@prisma/composer';
import {
  prismaPostgres,
  service,
  simpleConfig,
  storageBucket,
  variable,
} from '@prisma/composer-prisma-cloud/control';
import { defineConfig as orm, postgres17, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  composer: simpleConfig('services', ({ environment }) => ({
    database: prismaPostgres({
      migrate: resolve(
        [environment.name],
        ([name]) =>
          `bunx prisma db migrate --to ${name === 'dev' ? '@contract' : name === 'production' ? 'production' : 'preview'} --db "$DATABASE_URL"`,
      ),
    }),
    uploads: storageBucket(),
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
