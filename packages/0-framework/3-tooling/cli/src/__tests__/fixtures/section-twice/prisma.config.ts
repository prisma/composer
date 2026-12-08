import { definePrismaConfig } from '@prisma/cli-engine';
import app from '../section-app/module.ts';

const section = {
  app,
  extensions: [],
  state: {
    extension: 'test/pack',
    create: () => {
      throw new Error('these tests never converge');
    },
  },
};

export default definePrismaConfig({ deploy: section, composer: section });
