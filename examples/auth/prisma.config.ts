import { defineConfig as composer, dotenv, environmentVariables } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import authPack from '@prisma/composer-prisma-cloud/auth/pack';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { defineConfig as orm, postgres17, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

// The ORM config anchors the (empty) app contract and the migrations
// directory, and declares the auth extension pack — `prisma migration
// plan` materialises the pack's shipped migrations into migrations/auth/, and
// the deploy's migration step migrates BOTH spaces. The deploy lowering loads
// this file by path (from the postgres resource's `config`); the app build
// never imports it.
// Regenerate contract.{json,d.ts}: prisma contract emit --config prisma.config.ts
export default definePrismaConfig({
  // Composer's control-plane config (ADR-0017), read only by the deploy
  // tooling and never imported by app code.
  composer: composer({
    entry: './module.ts',
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
    config: [dotenv(), environmentVariables()],
    secrets: [dotenv(), environmentVariables()],
  }),
  orm: orm({
    contract: {
      path: './contract.prisma',
      requiredCapabilities: [...postgres17, ...postgresDriver],
    },
    extensions: [authPack],
  }),
});
