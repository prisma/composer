import { describe, expect, test } from 'bun:test';
import { appRoot, Load } from '@internal/core';
import { composeApplicationTopology } from '@internal/lowering/builds';
import { service, simpleConfig } from '../control/simple-config.ts';
import { compute } from '../exports/index.ts';
import { isUrlVariableNode, urlVariables } from '../url-variable.ts';

const commands = { install: 'npm ci', build: 'npm run build', start: 'node server.js' };

const loadApp = (config: ReturnType<typeof simpleConfig>) => {
  if (config.app === undefined) throw new Error('simpleConfig() returned no app');
  return Load(config.app);
};

/** The app `shop` written in code, with one node-built Service per name. */
const codeApp = (names: readonly string[]) =>
  Load(
    appRoot('shop', ({ provision }) => {
      for (const name of names) {
        provision(
          compute({
            name,
            deps: {},
            build: {
              extension: '@prisma/composer/node',
              type: 'node',
              module: `file:///app/${name}/service.ts`,
              entry: 'server.js',
            },
          }),
          { id: name },
        );
      }
    }),
  );

describe('service()', () => {
  test('refuses a Service without a start command', () => {
    expect(() => service({ install: 'npm ci', build: 'npm run build' } as never)).toThrow(
      /service\(\) needs `start`/,
    );
  });

  test('refuses a Service without a build command', () => {
    expect(() => service({ install: 'npm ci', start: 'node server.js' } as never)).toThrow(
      /service\(\) needs `build`/,
    );
  });

  test('refuses a Service without an install command, so Composer never chooses one', () => {
    expect(() => service({ build: 'npm run build', start: 'node server.js' } as never)).toThrow(
      /service\(\) needs `install`: the command that installs the Service's dependencies/,
    );
  });

  test('refuses an empty command', () => {
    expect(() => service({ ...commands, build: ' ' })).toThrow(/needs `build`/);
    expect(() => service({ ...commands, install: '' })).toThrow(/needs `install`/);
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
      type: 'commands',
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

  test("writes each Service's URL to its entry's variable", () => {
    const graph = loadApp(simpleConfig('shop', { api: service(commands), web: service(commands) }));

    expect(urlVariables(graph)).toEqual([
      { address: 'shop.apiUrl', name: 'API_URL', service: 'shop.api' },
      { address: 'shop.webUrl', name: 'WEB_URL', service: 'shop.web' },
    ]);
  });

  test('a template Service and the same Service written in code have the same address', () => {
    const services = (graph: ReturnType<typeof Load>) =>
      graph.nodes.filter((entry) => entry.node.kind === 'service').map((entry) => entry.id);

    expect(services(loadApp(simpleConfig('shop', { api: service(commands) })))).toEqual([
      'shop.api',
    ]);
    expect(services(loadApp(simpleConfig('shop', { api: service(commands) })))).toEqual(
      services(codeApp(['api'])),
    );
  });

  test('a template app sends the application topology of the same app written in code', () => {
    const template = loadApp(
      simpleConfig('shop', { api: service(commands), web: service(commands) }),
    );

    expect(composeApplicationTopology(template, isUrlVariableNode)).toEqual(
      composeApplicationTopology(codeApp(['api', 'web'])),
    );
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

  test('refuses an entry name that cannot be a provision id, or that starts with a digit', () => {
    expect(() => simpleConfig('shop', { 'api-v2': service(commands) })).toThrow(
      /the entry name "api-v2" can't be used\. An entry name is the Service's provision id, which takes only letters and digits/,
    );
    expect(() => simpleConfig('shop', { '2api': service(commands) })).toThrow(
      /the entry name "2api" can't be used.*its URL variable \(API_URL for api\) must/,
    );
  });

  test("refuses an entry that takes the name of another entry's URL variable node", () => {
    expect(() =>
      simpleConfig('shop', { api: service(commands), apiUrl: service(commands) }),
    ).toThrow(/the entry "apiUrl" takes the name Composer gives the URL variable of "api"/);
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
