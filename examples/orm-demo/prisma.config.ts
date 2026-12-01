import { defineConfig as composer } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { defineConfig as orm, postgres17, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

// The ORM config anchors the contract source and the migrations
// directory on the filesystem. The deploy lowering loads it (by path, from the
// postgres resource's `config`) to resolve `migrations/` — the app build
// never imports it. It names no database: the deploy passes the ORM the one
// it provisioned, and the framework injects the URL at hydrate.
// Regenerate contract.{json,d.ts}: prisma contract emit --config prisma.config.ts
export default definePrismaConfig({
  // Composer's control-plane config (ADR-0017), read only by the deploy
  // tooling and never imported by app code.
  composer: composer({
    entry: './module.ts',
    extensions: [prismaCloud(), nodeBuild()],
    // ONE state store per deploy — the workspace-hosted ledger (reads
    // PRISMA_WORKSPACE_ID), shared by every deployer of this app.
    state: prismaState(),
  }),
  orm: orm({
    contract: {
      path: './contract.prisma',
      requiredCapabilities: [...postgres17, ...postgresDriver],
    },
  }),
});
