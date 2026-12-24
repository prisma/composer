import { describe, expect, test } from 'bun:test';
import { appRoot, Load, resolve } from '@internal/core';
import { composeApplicationTopology } from '@internal/lowering/builds';
import { bucket, config, prismaPostgres, service, variable } from '../control/config.ts';
import { prismaCloud, prismaState } from '../control/extension.ts';
import { bucket as codeBucket, compute, rawPostgres } from '../exports/index.ts';
import { templateVariables, writesTemplateVariables } from '../template-variables.ts';
import { isUrlVariableNode, urlVariable, urlVariables } from '../url-variable.ts';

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

  test('takes build: null for a Service with no build step', () => {
    expect(service({ ...commands, build: null }).options.build).toBeNull();
  });

  test('takes install: null for a Service with nothing to install', () => {
    expect(service({ ...commands, install: null }).options.install).toBeNull();
  });

  test('takes static in place of start for a static site', () => {
    const { start: _, ...withoutStart } = commands;

    expect(service({ ...withoutStart, static: 'dist' }).options).toEqual({
      install: 'npm ci',
      build: 'npm run build',
      static: 'dist',
    });
  });

  test('refuses both start and static', () => {
    expect(() => service({ ...commands, static: 'dist' } as never)).toThrow(
      /service\(\) takes `start` or `static`, not both/,
    );
  });

  test('refuses a Service with neither start nor static, and names both', () => {
    expect(() => service({ install: 'npm ci', build: 'npm run build' } as never)).toThrow(
      /service\(\) needs `start`[\s\S]*write `static` instead/,
    );
  });

  test('refuses an empty static folder', () => {
    const { start: _, ...withoutStart } = commands;

    expect(() => service({ ...withoutStart, static: ' ' })).toThrow(
      /service\(\) `static` must name the folder of static files to serve/,
    );
  });
});

describe('urlVariable()', () => {
  test('refuses a key that config() refuses for a Service', () => {
    expect(() => urlVariable({ service: 'database' })).toThrow(/"DATABASE_URL" is reserved/);
    expect(() => urlVariable({ service: 'api', key: 'composer' })).toThrow(
      /names starting with COMPOSER_/,
    );
    for (const key of ['web-app', '2web', '']) {
      expect(() => urlVariable({ service: 'web', key })).toThrow(
        /urlVariable\(\) `key` ".*" can't be used/,
      );
    }
  });

  test('names the variable and the node after the key when it differs from the provision id', () => {
    expect(urlVariable({ service: 'api', key: 'Backend' })).toMatchObject({
      name: 'backendUrl',
      props: { name: 'BACKEND_URL', service: 'api' },
    });
  });
});

describe('config() databases and buckets', () => {
  const app = () =>
    loadApp(
      config('shop', {
        database: prismaPostgres(),
        uploads: bucket(),
        api: service({ ...commands, dir: 'api' }),
      }),
    );

  test("gives every Service each database's and bucket's details, under the entry's name", () => {
    expect(
      templateVariables(app()).map(({ name, source, output }) => [name, source, output]),
    ).toEqual([
      ['API_URL', 'shop.api', 'endpoint-url'],
      ['DATABASE_URL', 'shop.database', 'url'],
      ['DATABASE_URL_POOLED', 'shop.database', 'pooledUrl'],
      ['UPLOADS_ENDPOINT', 'shop.uploads', 'url'],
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
        node.kind === 'resource' && !writesTemplateVariables(node) ? [[id, node.type]] : [],
      );

    expect(resources(app())).toEqual(resources(code));
  });

  test("keeps the database's migrate command and folder in its props, as rawPostgres() does in code", () => {
    const graph = loadApp(
      config('shop', {
        database: prismaPostgres({ migrate: 'prisma db migrate --to production', dir: './api' }),
        api: service(commands),
      }),
    );
    const database = graph.nodes.find(({ id }) => id === 'shop.database')?.node;

    expect(database?.kind === 'resource' ? database.props : undefined).toEqual({
      migrate: 'prisma db migrate --to production',
      dir: './api',
    });
  });

  test('resolves a migrate command computed per environment by a function', () => {
    const section = config('shop', {
      database: prismaPostgres({
        migrate: ({ environment }) =>
          resolve([environment.name], ([name]) =>
            name === 'dev' ? 'migrate --to @contract' : `migrate --to ${name}`,
          ),
      }),
      api: service(commands),
    });
    const migrateIn = (environment: string) => {
      if (section.app === undefined) throw new Error('config() returned no app');
      const database = Load(section.app, { environment: { name: environment } }).nodes.find(
        ({ id }) => id === 'shop.database',
      )?.node;
      return database?.kind === 'resource' ? database.props['migrate'] : undefined;
    };

    expect(migrateIn('production')).toBe('migrate --to production');
    expect(migrateIn('dev')).toBe('migrate --to @contract');
  });

  test('refuses an empty migrate command, and a folder with no command', () => {
    expect(() => prismaPostgres({ migrate: ' ' })).toThrow(/`migrate` must be the command/);
    expect(() => prismaPostgres({ dir: './api' })).toThrow(/there is no `migrate`/);
  });

  test("an entry's id is its resource's address; its key still names the variables", () => {
    const graph = loadApp(
      config('shop', {
        orders: prismaPostgres({ id: 'database' }),
        files: bucket({ id: 'uploads' }),
        api: service(commands),
      }),
    );

    expect(
      templateVariables(graph)
        .filter(({ output }) => output !== 'endpoint-url')
        .map(({ name, source }) => [name, source]),
    ).toEqual([
      ['ORDERS_URL', 'shop.database'],
      ['ORDERS_URL_POOLED', 'shop.database'],
      ['FILES_ENDPOINT', 'shop.uploads'],
      ['FILES_BUCKET', 'shop.uploads'],
      ['FILES_ACCESS_KEY_ID', 'shop.uploads'],
      ['FILES_SECRET_ACCESS_KEY', 'shop.uploads'],
    ]);
  });

  test('renaming a resource entry that keeps its id keeps the resource', () => {
    const resources = (section: ReturnType<typeof config>) =>
      loadApp(section).nodes.flatMap(({ id, node }) =>
        node.kind === 'resource' && !writesTemplateVariables(node) ? [id] : [],
      );

    expect(
      resources(
        config('shop', {
          orders: prismaPostgres({ id: 'database' }),
          api: service(commands),
        }),
      ),
    ).toEqual(resources(config('shop', { database: prismaPostgres(), api: service(commands) })));
  });

  test('refuses an id that cannot be a provision id, and an option it does not have', () => {
    expect(() => bucket({ id: 'up-loads' })).toThrow(/bucket\(\) `id` "up-loads" can't be used/);
    expect(() => prismaPostgres({ name: 'x' } as never)).toThrow(
      /prismaPostgres\(\) has no option `name`/,
    );
  });

  test('refuses an entry that would write a variable another entry writes', () => {
    expect(() =>
      config('shop', { database: prismaPostgres(), databaseVariables: service(commands) }),
    ).toThrow(
      /the Service of entry "databaseVariables" and the node that writes the variables of entry "database" would both have the provision id "databaseVariables"/,
    );
  });

  test('still refuses a Service whose URL would be DATABASE_URL', () => {
    expect(() => config('shop', { database: service(commands) })).toThrow(
      /"DATABASE_URL" is reserved/,
    );
  });

  test('refuses an app with only databases and buckets', () => {
    expect(() => config('shop', { database: prismaPostgres() })).toThrow(
      /needs at least one Service/,
    );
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

  test('keeps a static folder, a null install and a null build in the build of a Service', () => {
    const section = config('shop', {
      web: service({ install: null, build: null, static: 'public' }),
    });
    const [web] = loadApp(section).nodes.flatMap(({ node }) =>
      node.kind === 'service' ? [node] : [],
    );

    expect(web?.build).toMatchObject({
      type: 'commands',
      install: null,
      build: null,
      static: 'public',
    });
    expect(web?.build).not.toHaveProperty('start');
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
      /entries "api" and "Api" would both write API_URL/,
    );
  });

  test('refuses an entry name that cannot be a provision id, or that starts with a digit', () => {
    expect(() => config('shop', { 'api-v2': service(commands) })).toThrow(
      /the entry name "api-v2" can't be used\. An entry name takes only letters and digits, because it is a provision id unless the entry sets `id`/,
    );
    expect(() => config('shop', { '2api': service(commands) })).toThrow(
      /the entry name "2api" can't be used.*its variables \(API_URL for api\) must/,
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

  test('refuses an entry that is not a service(), prismaPostgres() or bucket()', () => {
    expect(() => config('shop', { web: service(commands), api: commands as never })).toThrow(
      /entry "api" is not a template entry/,
    );
  });

  test('refuses the bucket() written in code, and names the import of the template entry', () => {
    expect(() =>
      config('shop', {
        web: service(commands),
        uploads: codeBucket({ name: 'uploads' }) as never,
      }),
    ).toThrow(/imported from @prisma\/composer-prisma-cloud\/control/);
  });

  test('refuses an app with no Services', () => {
    expect(() => config('shop', {})).toThrow(/needs at least one Service/);
  });
});

describe('config() with a function', () => {
  test('builds the root from the function, with the Prisma Cloud and Node build extensions and the hosted state', () => {
    const section = config('shop', ({ provision }) => {
      provision(rawPostgres({ name: 'database' }), { id: 'database' });
    });

    expect(section.app?.name).toBe('shop');
    expect(section.extensions.map(({ id }) => id)).toEqual([
      '@prisma/composer-prisma-cloud',
      '@prisma/composer/node',
    ]);
    expect(section.state.extension).toBe(prismaState().extension);
    expect(loadApp(section).nodes.map(({ id }) => id)).toContain('shop.database');
  });

  test('adds the extensions it is given, and one with the id of a default replaces that default', () => {
    const extra = { id: 'third-party-module', nodes: {} };
    const ownCloud = prismaCloud({ workspaceId: 'ws' });
    const extensionsWith = (options: Parameters<typeof config>[2]) =>
      config('shop', () => {}, options).extensions;

    expect(extensionsWith({ extensions: [extra] }).map(({ id }) => id)).toEqual([
      '@prisma/composer-prisma-cloud',
      '@prisma/composer/node',
      'third-party-module',
    ]);
    expect(extensionsWith({ extensions: [ownCloud] })).toEqual([
      expect.objectContaining({ id: '@prisma/composer/node' }),
      ownCloud,
    ]);
  });

  test('provisioning each former entry under its key keeps every address', () => {
    const addresses = (section: ReturnType<typeof config>) =>
      loadApp(section)
        .nodes.filter(
          ({ node }) =>
            node.kind === 'service' || (node.kind === 'resource' && !writesTemplateVariables(node)),
        )
        .map(({ id }) => id)
        .sort();
    const list = config('shop', {
      database: prismaPostgres(),
      uploads: bucket(),
      api: service(commands),
    });
    const code = config('shop', ({ provision }) => {
      provision(rawPostgres({ name: 'database' }), { id: 'database' });
      provision(codeBucket({ name: 'uploads' }), { id: 'uploads' });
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
    });

    expect(addresses(code)).toEqual(addresses(list));
    expect(addresses(code)).toEqual(['shop.api', 'shop.database', 'shop.uploads']);
  });
});

describe('config() variables', () => {
  const app = () =>
    loadApp(
      config('shop', {
        stripe: variable.secret({ name: 'STRIPE_KEY' }),
        from: variable({ name: 'EMAIL_FROM' }),
        api: service(commands),
        web: service(commands),
      }),
    );

  test('every template Service reads every declared variable, so the deploy treats them as it treats any read', () => {
    expect(
      app()
        .valueReads.map(({ reader, resource }) => [reader, resource])
        .sort(),
    ).toEqual([
      ['shop.api', 'shop.from'],
      ['shop.api', 'shop.stripe'],
      ['shop.web', 'shop.from'],
      ['shop.web', 'shop.stripe'],
    ]);
  });

  test("a template Service's input requires every declared variable", async () => {
    const api = app().nodes.find(({ id }) => id === 'shop.api')?.node;
    const schema = api?.kind === 'service' ? api.inputSchema : undefined;
    if (schema === undefined) throw new Error('the template Service has no input schema');

    expect(await schema['~standard'].validate({ STRIPE_KEY: 'x', EMAIL_FROM: 'y' })).toEqual({
      value: { STRIPE_KEY: 'x', EMAIL_FROM: 'y' },
    });
    expect(await schema['~standard'].validate({ EMAIL_FROM: 'y' })).toEqual({
      issues: [{ message: 'STRIPE_KEY must be present', path: ['STRIPE_KEY'] }],
    });
  });

  test('a Service of an app with no variables has no input, as in code', () => {
    const api = loadApp(config('shop', { api: service(commands) })).nodes.find(
      ({ id }) => id === 'shop.api',
    )?.node;

    expect(api?.kind === 'service' ? api.inputSchema : 'not a service').toBeUndefined();
  });

  test("refuses a variable whose name an entry's own variables use", () => {
    expect(() =>
      config('shop', {
        api: service(commands),
        apiUrl2: variable({ name: 'API_URL' }),
      }),
    ).toThrow(/entries "api" and "apiUrl2" would both write API_URL/);
  });
});
