import { definePrismaConfig } from '@prisma/cli-engine';
import { defineConfig, postgres17, postgresDriver } from '@prisma/orm-postgres/config';
import { authPack } from '../../../../pack/index.ts';

export default definePrismaConfig({
  orm: defineConfig({
    contract: {
      path: './contract.prisma',
      requiredCapabilities: [...postgres17, ...postgresDriver],
    },
    output: '../emitted',
    migrations: { dir: '../emitted/migrations' },
    extensions: [authPack],
  }),
});
