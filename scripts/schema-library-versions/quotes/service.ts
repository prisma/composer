import node from '@prisma/composer/node';
import { compute } from '@prisma/composer-prisma-cloud';
import { quotesContract } from './contract.ts';
import { quotesInput } from './input.ts';

export default compute({
  name: 'quotes',
  deps: {},
  input: quotesInput,
  build: node({ module: import.meta.url, entry: './dist/server.mjs' }),
  expose: { rpc: quotesContract },
});
