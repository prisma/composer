import { appRoot, service } from '@internal/core';

const web = service({
  name: 'web',
  extension: 'test/pack',
  type: 'fixture/service',
  inputs: {},
  params: {},
  build: { extension: 'test/build', type: 'node', module: import.meta.url, entry: 'server.js' },
});

export default appRoot('section-app-identity', ({ provision }) => {
  provision(web, { id: 'web' });
});
