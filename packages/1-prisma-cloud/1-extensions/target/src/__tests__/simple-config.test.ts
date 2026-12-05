import { describe, expect, test } from 'bun:test';
import { appRoot, Load } from '@internal/core';
import { composeApplicationTopology } from '@internal/lowering/builds';
import { bucket, prismaPostgres, service, simpleConfig } from '../control/simple-config.ts';
import { bucket as codeBucket, compute, rawPostgres } from '../exports/index.ts';
import { isTemplateVariablesNode, templateVariables } from '../template-variables.ts';
import { isUrlVariableNode, urlVariables } from '../url-variable.ts';

const commands = { build: 'npm run build', start: 'node server.js' };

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

  test('refuses an empty install command, which can be left out instead', () => {
    expect(() => service({ ...commands, install: '' })).toThrow(
      /service\(\) `install` is empty: leave it out, or write the command/,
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

describe('simpleConfig() databases, buckets and release commands', () => {
  const app = () =>
    loadApp(
      simpleConfig('shop', {
        database: prismaPostgres(),
        uploads: bucket(),
        api: service({ ...commands, dir: 'api', release: 'npx prisma migrate deploy' }),
      }),
    );

  test("gives every Service each database's and bucket's details, under the entry's name", () => {
    expect(
      templateVariables(app()).map(({ name, source, output }) => [name, source, output]),
    ).toEqual([
      ['API_URL', 'shop.api', 'endpoint-url'],
      ['DATABASE_URL', 'shop.database', 'url'],
      ['DATABASE_URL_POOLED', 'shop.database', 'pooledUrl'],
      ['UPLOADS_ENDPOINT', 'shop.uploads', 'endpoint'],
      ['UPLOADS_BUCKET', 'shop.uploads', 'bucket'],
      ['UPLOADS_ACCESS_KEY_ID', 'shop.uploads', 'accessKeyId'],
      ['UPLOADS_SECRET_ACCESS_KEY', 'shop.uploads', 'secretAccessKey'],
    ]);
  });

  test('a template database and bucket are the nodes the same app writes in code', () => {
    const code = Load(
      appRoot('shop', ({ provision }) => {
        provision(rawPostgres({ name: 'database' }), { id: 'database' });
        provision(codeBucket({ name: 'uploads' }), { id: 'uploads' });
      }),
    );
    const resources = (graph: ReturnType<typeof Load>) =>
      graph.nodes.flatMap(({ id, node }) =>
        node.kind === 'resource' && !isTemplateVariablesNode(node) ? [[id, node.type]] : [],
      );

    expect(resources(app())).toEqual(resources(code));
  });

  test('keeps the release command in the build of its Service', () => {
    const api = app().nodes.find(({ id }) => id === 'shop.api')?.node;

    expect(api?.kind === 'service' ? api.build : undefined).toMatchObject({
      dir: 'api',
      release: 'npx prisma migrate deploy',
    });
  });

  test('refuses an empty release command, which can be left out instead', () => {
    expect(() => service({ ...commands, release: ' ' })).toThrow(/`release` is empty/);
  });

  test('refuses an entry that would write a variable another entry writes', () => {
    expect(() =>
      simpleConfig('shop', { database: prismaPostgres(), databaseVariables: service(commands) }),
    ).toThrow(/takes the name Composer gives the variables of "database"/);
  });

  test('still refuses a Service whose URL would be DATABASE_URL', () => {
    expect(() => simpleConfig('shop', { database: service(commands) })).toThrow(
      /"DATABASE_URL" is reserved/,
    );
  });

  test('refuses an app with only databases and buckets', () => {
    expect(() => simpleConfig('shop', { database: prismaPostgres() })).toThrow(
      /needs at least one Service/,
    );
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
      /entries "api" and "Api" would both write API_URL/,
    );
  });

  test('refuses an entry name that cannot be a provision id, or that starts with a digit', () => {
    expect(() => simpleConfig('shop', { 'api-v2': service(commands) })).toThrow(
      /the entry name "api-v2" can't be used\. An entry name is a provision id, which takes only letters and digits/,
    );
    expect(() => simpleConfig('shop', { '2api': service(commands) })).toThrow(
      /the entry name "2api" can't be used.*its variables \(API_URL for api\) must/,
    );
  });

  test("refuses an entry that takes the name of another entry's URL variable node", () => {
    expect(() =>
      simpleConfig('shop', { api: service(commands), apiUrl: service(commands) }),
    ).toThrow(/the entry "apiUrl" takes the name Composer gives the variables of "api"/);
  });

  test('refuses an entry that is not a service(), prismaPostgres() or bucket()', () => {
    expect(() => simpleConfig('shop', { web: service(commands), api: commands as never })).toThrow(
      /entry "api" is not a template entry/,
    );
  });

  test('refuses an app with no Services', () => {
    expect(() => simpleConfig('shop', {})).toThrow(/needs at least one Service/);
  });
});
