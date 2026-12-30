import { pathToFileURL } from 'node:url';
import * as nextjs from '@prisma/composer/nextjs/control';
import * as node from '@prisma/composer/node/control';

const service = process.argv[2];
const { default: declaration } = await import(`./${service}/build.mjs`);
const control = service === 'web' ? nextjs : node;
const bundle = await control.assemble({
  address: `app.${service}`,
  cwd: import.meta.dirname,
  configDirectory: import.meta.dirname,
  build: declaration,
});
const wrapper = await import(pathToFileURL(`${bundle.dir}/main.mjs`).href);
console.log(`${service} is ${wrapper.default.name}`);
