import app from './module.ts';

export default {
  composer: {
    app,
    extensions: [],
    state: { extension: 'test/pack', create: () => ({}) },
  },
};
