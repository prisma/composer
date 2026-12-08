import { definePrismaConfig } from '@prisma/cli-engine';
import app from '../section-app/module.ts';

// `composer` is the section's former name.
export default definePrismaConfig({
  composer: {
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
