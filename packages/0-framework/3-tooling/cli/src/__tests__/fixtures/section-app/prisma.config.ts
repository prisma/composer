import { definePrismaConfig } from '@prisma/cli-engine';
import app from './module.ts';

export default definePrismaConfig({
  deploy: {
    app,
    extensions: [],
    state: {
      extension: 'test/pack',
      create: () => {
        throw new Error('these tests never converge');
      },
    },
  },
});
