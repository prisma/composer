import { describe, expect, test } from 'bun:test';
import { appRoot, Load } from '@internal/core';
import { service, simpleConfig } from '../control/simple-config.ts';
import { compute } from '../exports/index.ts';
import { urlVariableOf } from '../url-variable.ts';

const commands = { build: 'npm run build', start: 'node server.js' };

const loadApp = (config: ReturnType<typeof simpleConfig>) => {
  if (config.app === undefined) throw new Error('simpleConfig() returned no app');
  return Load(config.app);
};

describe('service()', () => {
  test('refuses a Service without a start command', () => {
    expect(() => service({ build: 'npm run build' } as never)).toThrow(/service\(\) needs `start`/);
  });

  test('refuses a Service without a build command', () => {
    expect(() => service({ start: 'node server.js' } as never)).toThrow(
      /service\(\) needs `build`/,
    );
  });

  test('refuses an empty command', () => {
    expect(() => service({ build: ' ', start: 'node server.js' })).toThrow(/needs `build`/);
  });

  test('refuses an option it does not have', () => {
    expect(() => service({ ...commands, root: 'api' } as never)).toThrow(
      /service\(\) has no option `root`/,
    );
  });

  test('refuses a port outside 1 to 65535', () => {
    expect(() => service({ ...commands, port: 70000 })).toThrow(/whole number from 1 to 65535/);
  });
});

describe('simpleConfig()', () => {
  test('keeps the commands as written in the build of each Service', () => {
    const config = simpleConfig('shop', {
      api: service({ ...commands, install: 'pnpm install --frozen-lockfile', dir: 'api' }),
    });
    const [api] = loadApp(config).nodes.flatMap(({ node }) =>
      node.kind === 'service' ? [node] : [],
    );

    expect(api?.build).toMatchObject({
      type: 'service',
      dir: 'api',
      install: 'pnpm install --frozen-lockfile',
      build: 'npm run build',
      start: 'node server.js',
    });
  });

  test('binds a written port to the Service, so Compute routes to the port it listens on', () => {
    const graph = loadApp(simpleConfig('shop', { api: service({ ...commands, port: 8080 }) }));

    expect(graph.params).toEqual([{ serviceAddress: 'shop.api', slot: 'port', binding: 8080 }]);
  });

  test("gives each Service its entry's URL variable", () => {
    const config = simpleConfig('shop', { api: service(commands), web: service(commands) });
    const variables = loadApp(config).nodes.map(({ id, node }) => [id, urlVariableOf(node)]);

    expect(variables).toContainEqual(['shop.api', 'API_URL']);
    expect(variables).toContainEqual(['shop.web', 'WEB_URL']);
  });

  test('a template Service and the same Service written in code have the same address', () => {
    const template = loadApp(simpleConfig('shop', { api: service(commands) }));
    const code = Load(
      appRoot('shop', ({ provision }) => {
        provision(
          compute({
            name: 'api',
            deps: {},
            build: {
              extension: '@prisma/composer/node',
              type: 'node',
              module: 'file:///app/api/service.ts',
              entry: 'server.js',
            },
          }),
          { id: 'api' },
        );
      }),
    );
    const services = (graph: typeof code) =>
      graph.nodes.filter((entry) => entry.node.kind === 'service').map((entry) => entry.id);

    expect(services(template)).toEqual(['shop.api']);
    expect(services(template)).toEqual(services(code));
  });

  test('refuses an entry whose URL variable Prisma Cloud reserves', () => {
    expect(() => simpleConfig('shop', { database: service(commands) })).toThrow(
      /"DATABASE_URL" is reserved/,
    );
  });

  test('refuses an entry whose URL variable starts with COMPOSER_', () => {
    expect(() => simpleConfig('shop', { composer: service(commands) })).toThrow(
      /names starting with COMPOSER_ are Composer's own/,
    );
  });

  test('refuses two entries that would write the same URL variable', () => {
    expect(() => simpleConfig('shop', { api: service(commands), Api: service(commands) })).toThrow(
      /entries "api" and "Api" would both write their URL to API_URL/,
    );
  });

  test('refuses an entry that is not a service()', () => {
    expect(() => simpleConfig('shop', { api: commands as never })).toThrow(
      /entry "api" is not a Service/,
    );
  });

  test('refuses an app with no Services', () => {
    expect(() => simpleConfig('shop', {})).toThrow(/needs at least one Service/);
  });
});
