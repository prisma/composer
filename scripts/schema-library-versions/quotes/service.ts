import node from '@prisma/composer/node';
import { compute } from '@prisma/composer-prisma-cloud';
import { emailSender } from '@prisma/composer-prisma-cloud/email';
import { quotesContract } from './contract.ts';
import { quotesInput } from './input.ts';
import { templates } from './templates.ts';

export default compute({
  name: 'quotes',
  deps: { email: emailSender(templates) },
  input: quotesInput,
  build: node({ module: import.meta.url, entry: './dist/server.mjs' }),
  expose: { rpc: quotesContract },
});
