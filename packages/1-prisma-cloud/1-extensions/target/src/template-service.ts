/**
 * The service module of every Service written with `service()` in `simpleConfig()`: the
 * artifact's boot wrapper is built from it, and the bootstrap calls its default export's
 * `run()`. Such a Service has no dependencies and no input, so one node serves them all; the
 * address the bootstrap passes to `run()` says which Service it is.
 */
import { compute } from './compute.ts';
import { PRISMA_CLOUD_EXTENSION_ID } from './extension-id.ts';

export default compute({
  name: 'service',
  deps: {},
  build: {
    extension: PRISMA_CLOUD_EXTENSION_ID,
    type: 'service',
    module: import.meta.url,
    entry: '.prisma/launcher.mjs',
  },
});
