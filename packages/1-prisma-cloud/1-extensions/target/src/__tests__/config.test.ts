import { describe, expect, test } from 'bun:test';
import { appRoot, Load } from '@internal/core';
import { composeApplicationTopology } from '@internal/lowering/builds';
import { config, service } from '../control/config.ts';
import { compute } from '../exports/index.ts';
import { isUrlVariableNode, urlVariables } from '../url-variable.ts';

const commands = { install: 'npm ci', build: 'npm run build', start: 'node server.js' };

const loadApp = (section: ReturnType<typeof config>) => {
  if (section.app === undefined) throw new Error('config() returned no app');
  return Load(section.app);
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

  test('refuses an id that cannot be a provision id', () => {
    expect(() => service({ ...commands, id: 'api-v2' })).toThrow(
      /service\(\) `id` "api-v2" can't be used\. It is the Service's provision id, which takes only letters and digits/,
    );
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

describe('config()', () => {
  test('keeps the commands as written in the build of each Service', () => {
    const section = config('shop', {
      api: service({ ...commands, install: 'pnpm install --frozen-lockfile', dir: 'api' }),
    });
    const [api] = loadApp(section).nodes.flatMap(({ node }) =>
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
    const graph = loadApp(config('shop', { api: service({ ...commands, port: 8080 }) }));

    expect(graph.params).toEqual([{ serviceAddress: 'shop.api', slot: 'port', binding: 8080 }]);
  });

  test("writes each Service's URL to its entry's variable", () => {
    const graph = loadApp(config('shop', { api: service(commands), web: service(commands) }));

    expect(urlVariables(graph)).toEqual([
      { address: 'shop.apiUrl', name: 'API_URL', service: 'shop.api' },
      { address: 'shop.webUrl', name: 'WEB_URL', service: 'shop.web' },
    ]);
  });

  test('a template Service and the same Service written in code have the same address', () => {
    const services = (graph: ReturnType<typeof Load>) =>
      graph.nodes.filter((entry) => entry.node.kind === 'service').map((entry) => entry.id);

    expect(services(loadApp(config('shop', { api: service(commands) })))).toEqual(['shop.api']);
    expect(services(loadApp(config('shop', { api: service(commands) })))).toEqual(
      services(codeApp(['api'])),
    );
  });

  test("an entry's id is its Service's address, and its key still names the URL variable", () => {
    const graph = loadApp(
      config('shop', { backend: service({ ...commands, id: 'api', port: 8080 }) }),
    );

    expect(graph.nodes.filter((entry) => entry.node.kind === 'service').map((e) => e.id)).toEqual([
      'shop.api',
    ]);
    expect(graph.params).toEqual([{ serviceAddress: 'shop.api', slot: 'port', binding: 8080 }]);
    expect(urlVariables(graph)).toEqual([
      { address: 'shop.backendUrl', name: 'BACKEND_URL', service: 'shop.api' },
    ]);
  });

  test('renaming a key that keeps its id keeps the Service and changes only its URL variable', () => {
    const before = loadApp(config('shop', { api: service(commands) }));
    const after = loadApp(config('shop', { backend: service({ ...commands, id: 'api' }) }));

    expect(composeApplicationTopology(after, isUrlVariableNode)).toEqual(
      composeApplicationTopology(before, isUrlVariableNode),
    );
    expect(urlVariables(before)).toEqual([
      { address: 'shop.apiUrl', name: 'API_URL', service: 'shop.api' },
    ]);
    expect(urlVariables(after)).toEqual([
      { address: 'shop.backendUrl', name: 'BACKEND_URL', service: 'shop.api' },
    ]);
  });

  test('a key that changes only its case keeps its URL node, so the deploy keeps its variable', () => {
    const before = loadApp(config('shop', { api: service(commands) }));
    const after = loadApp(config('shop', { Api: service({ ...commands, id: 'api' }) }));

    expect(urlVariables(after)).toEqual(urlVariables(before));
    expect(urlVariables(after)).toEqual([
      { address: 'shop.apiUrl', name: 'API_URL', service: 'shop.api' },
    ]);
  });

  test('refuses two entries whose Services would have the same provision id', () => {
    expect(() =>
      config('shop', {
        api: service(commands),
        backend: service({ ...commands, id: 'api' }),
      }),
    ).toThrow(
      /the Service of entry "api" and the Service of entry "backend" would both have the provision id "api"/,
    );
  });

  test('a template app sends the application topology of the same app written in code', () => {
    const template = loadApp(config('shop', { api: service(commands), web: service(commands) }));

    expect(composeApplicationTopology(template, isUrlVariableNode)).toEqual(
      composeApplicationTopology(codeApp(['api', 'web'])),
    );
  });

  test('refuses an entry whose URL variable Prisma Cloud reserves', () => {
    expect(() => config('shop', { database: service(commands) })).toThrow(
      /"DATABASE_URL" is reserved/,
    );
  });

  test('refuses an entry whose URL variable starts with COMPOSER_', () => {
    expect(() => config('shop', { composer: service(commands) })).toThrow(
      /names starting with COMPOSER_ are Composer's own/,
    );
  });

  test('refuses two entries that would write the same URL variable', () => {
    expect(() => config('shop', { api: service(commands), Api: service(commands) })).toThrow(
      /entries "api" and "Api" would both write their URL to API_URL/,
    );
  });

  test('refuses an entry name that cannot be a provision id, or that starts with a digit', () => {
    expect(() => config('shop', { 'api-v2': service(commands) })).toThrow(
      /the entry name "api-v2" can't be used\. An entry name takes only letters and digits, because it is the Service's provision id unless the entry sets `id`/,
    );
    expect(() => config('shop', { '2api': service(commands) })).toThrow(
      /the entry name "2api" can't be used.*its URL variable \(API_URL for api\) must/,
    );
  });

  test("refuses an entry that takes the name of another entry's URL variable node", () => {
    expect(() => config('shop', { api: service(commands), apiUrl: service(commands) })).toThrow(
      /the Service of entry "apiUrl" and the node that writes the URL variable of entry "api" would both have the provision id "apiUrl"/,
    );
  });

  test("refuses an id that takes the name of an entry's URL variable node", () => {
    expect(() =>
      config('shop', { api: service(commands), web: service({ ...commands, id: 'apiUrl' }) }),
    ).toThrow(
      /the Service of entry "web" and the node that writes the URL variable of entry "api" would both have the provision id "apiUrl"/,
    );
  });

  test('refuses an entry that is not a service()', () => {
    expect(() => config('shop', { api: commands as never })).toThrow(
      /entry "api" is not a Service/,
    );
  });

  test('refuses an app with no Services', () => {
    expect(() => config('shop', {})).toThrow(/needs at least one Service/);
  });
});
