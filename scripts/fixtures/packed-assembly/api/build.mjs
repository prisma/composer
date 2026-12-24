import node from '@prisma/composer/node';

export default node({
  module: new URL('./service.ts', import.meta.url).href,
  entry: './server.mjs',
});
