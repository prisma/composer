import { defineConfig, postgres17, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

// Anchors the contract source and migrations/ on disk. The deploy lowering
// loads it (by path, from the postgres resource's `config`) to find the
// migrations — the app build never imports it. It names no database: the
// deploy passes the ORM the one it provisioned.
// Regenerate contract.{json,d.ts}: prisma contract emit --config prisma.config.ts
export default definePrismaConfig({
  orm: defineConfig({
    contract: {
      path: './contract.prisma',
      requiredCapabilities: [...postgres17, ...postgresDriver],
    },
  }),
});
