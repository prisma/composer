import { compute } from '../compute.ts';
import { PRISMA_CLOUD_EXTENSION_ID } from '../extension-id.ts';

// The boot wrapper of every template Service is built from this module and calls the default
// export's `run()` with the Service's address. This node is never assembled itself.
export default compute({
  name: 'service',
  deps: {},
  build: { extension: PRISMA_CLOUD_EXTENSION_ID, type: 'commands' },
});
