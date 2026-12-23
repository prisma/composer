import { expect, test } from 'bun:test';
import { appRoot, Load } from '@prisma/composer';
import node from '@prisma/composer/node';
import { compute, urlVariable } from '@prisma/composer-prisma-cloud';
import { config, service, urlVariableName } from '@prisma/composer-prisma-cloud/control';

test('a generated module.ts declares the nodes config() declares, from the published entry points', () => {
  const web = compute({
    name: 'web',
    deps: {},
    build: node({ module: import.meta.url, dir: './artifact', entry: 'server.js' }),
  });
  const generated = appRoot('shop', ({ provision }) => {
    provision(web, { id: 'web' });
    provision(urlVariable({ service: 'web' }));
  });
  const { app } = config('shop', {
    web: service({ install: 'npm ci', build: 'npm run build', start: 'next start' }),
  });
  if (app === undefined) throw new Error('config() returned no app');

  const nodesOf = (root: typeof app) =>
    Load(root).nodes.map(({ id, node }) =>
      node.kind === 'resource'
        ? { id, type: node.type, props: node.props }
        : { id, kind: node.kind },
    );

  expect(nodesOf(generated)).toEqual(nodesOf(app));
});

test('/control still exports urlVariableName', () => {
  expect(urlVariableName('web')).toBe('WEB_URL');
});
