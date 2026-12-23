import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { appRoot, isSecretPointer, Load, module, secretSource } from '@internal/core';
import type {
  AppConfiguration,
  AppSecrets,
  PlatformVariableCheck,
  PreflightFindings,
} from '@internal/core/config';
import { platformVariableReaderText } from '@internal/core/config';
import { secretString } from '@internal/foundation/arktype';
import { isSecretString } from '@internal/foundation/secret';
import type { ManagementApiClient } from '@internal/lowering';
import node from '@internal/node';
import { assemble } from '@internal/node/control';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { type } from 'arktype';
import { PrismaCloudContainer } from '../container.ts';
import { bucket, config, prismaPostgres, service } from '../control/config.ts';
import { compute } from '../exports/index.ts';
import { generatedParam } from '../param.ts';
import { variable } from '../platform-variable.ts';
import { type PrismaCloudPreflightInput, runPreflight } from '../preflight.ts';
import { inputVariableNames } from '../preflight-names.ts';
import { templateVariableMarkerKey } from '../template-variables.ts';
import { secretVariable } from './variable-values.ts';

/** An ArkType copy of `value`: a transform elsewhere in the schema makes ArkType copy its whole input. */
const copyOf = <T>(value: T): T => {
  const out = type({ value: 'object', n: 'string.integer.parse' })({ value, n: '1' });
  if (out instanceof type.errors) throw new Error(out.summary);
  return out.value as T;
};

/** A resolved container matching `input.container` after the boundary move — preflight narrows it with `prismaCloudContainerOf`. */
const fakeContainer = (projectId: string, branchId: string | undefined) =>
  new PrismaCloudContainer(
    { appName: 'app', environment: branchId === undefined ? 'production' : 'pr-1' },
    projectId,
    branchId,
    branchId === undefined ? DEFAULT_BRANCH_ID : undefined,
  );

const DEFAULT_BRANCH_ID = 'br-default';

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};

interface Group {
  readonly id: string;
  readonly name: string;
  readonly class: 'production' | 'preview' | 'custom';
}

interface ReceivedVariable {
  readonly key: string;
  readonly updatedAt?: string;
  readonly isManagedBySystem?: boolean;
  /** Set on the branch itself instead of in its group. */
  readonly override?: boolean;
}

/** When a variable the test did not date was last changed. */
const DEFAULT_UPDATED_AT = '2026-01-01T00:00:00.000Z';

const STAGING_GROUP: Group = { id: 'vgrp_1', name: 'staging', class: 'custom' };

interface FakeState {
  /** The path of each request, with its branch id. */
  reads: string[];
  /** The method and path of each request that is not a read. */
  writes: string[];
  variables: ReceivedVariable[];
  /** The group the branch receives. Unset: `production` for the default branch, `preview` for any other. */
  group?: Group;
}

const emptyState = (): FakeState => ({ reads: [], writes: [], variables: [] });

const VARIABLES_OF_DEFAULT_BRANCH = `/v1/branches/${DEFAULT_BRANCH_ID}/variables`;

const groupOf = (state: FakeState, branchId: string): Group => {
  if (state.group !== undefined) return state.group;
  const builtIn = branchId === DEFAULT_BRANCH_ID ? 'production' : 'preview';
  return { id: builtIn, name: builtIn, class: builtIn };
};

/** What Prisma Cloud answers with to a read of `path`, or undefined for a route it does not have. */
const answerOf = (state: FakeState, path: string): unknown => {
  const [, branchId, variables] = /^\/v1\/branches\/([^/]+)(\/variables)?$/.exec(path) ?? [];
  if (branchId === undefined) return undefined;
  const group = groupOf(state, branchId);
  if (variables === undefined) return { data: { id: branchId, variableGroup: group } };
  return {
    data: state.variables.map((variable) => ({
      key: variable.key,
      isManagedBySystem: variable.isManagedBySystem ?? false,
      updatedAt: variable.updatedAt ?? DEFAULT_UPDATED_AT,
      source:
        variable.override === true ? { type: 'override' } : { type: 'group', group: group.name },
    })),
    pagination: { nextCursor: null, hasMore: false },
  };
};

/** A stubbed Management API client — test file, exempt from the no-bare-cast rule. */
const fakeClient = (state: FakeState): ManagementApiClient => {
  const write = (method: string) => async (path: string) => {
    state.writes.push(`${method} ${path}`);
    return { data: {}, response: new Response(null, { status: 201 }) };
  };
  return {
    GET: async (path: string, init: { params: { path: { branchId: string } } }) => {
      const read = path.replace('{branchId}', init.params.path.branchId);
      state.reads.push(read);
      const answer = answerOf(state, read);
      if (answer === undefined) throw new Error(`preflight must not read ${read}`);
      return { data: answer, response: new Response(null, { status: 200 }) };
    },
    POST: write('POST'),
    PUT: write('PUT'),
    PATCH: write('PATCH'),
    DELETE: write('DELETE'),
  } as unknown as ManagementApiClient;
};

const anySchema: StandardSchemaV1<unknown, unknown> = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};

/** Passes when every field named in `required` holds a secret: a secret box or a secret pointer. */
const requiresSecrets = (...required: string[]): StandardSchemaV1<unknown, unknown> => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) => {
      const record = typeof value === 'object' && value !== null ? value : {};
      const missing = required.filter((key) => {
        const field = Object.getOwnPropertyDescriptor(record, key)?.value;
        return !(isSecretString(field) || isSecretPointer(field));
      });
      return missing.length === 0
        ? { value }
        : { issues: missing.map((key) => ({ message: `${key} is required` })) };
    },
  },
});

/** Passes when at least one of `keys` is present. */
const requiresOneOf = (...keys: string[]): StandardSchemaV1<unknown, unknown> => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) => {
      const record = typeof value === 'object' && value !== null ? value : {};
      return keys.some((key) => key in record)
        ? { value }
        : { issues: [{ message: `one of ${keys.join(', ')} is required` }] };
    },
  },
});

/** Fails whatever it is given. */
const neverSchema: StandardSchemaV1<unknown, unknown> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: () => ({ issues: [{ message: 'region is required' }] }),
  },
};

const secretGraph = (schema: StandardSchemaV1<unknown, unknown> = anySchema) =>
  Load(
    appRoot('app', ({ provision }) => {
      provision(compute({ name: 'ingest', deps: {}, input: schema, build }), {
        id: 'ingest',
        input: { stripeKey: provision(variable.secret({ name: 'STRIPE_SECRET_KEY' })) },
      });
    }),
  );

const requiredSecretGraph = () => secretGraph(requiresSecrets('stripeKey'));

const noSecretGraph = () =>
  Load(
    module('app', ({ provision }) => {
      provision(compute({ name: 'ingest', deps: {}, build }), { id: 'ingest' });
    }),
  );

const generatedGraph = () =>
  Load(
    module('app', ({ provision }) => {
      provision(compute({ name: 'ingest', deps: {}, input: anySchema, build }), {
        id: 'ingest',
        input: { secret: generatedParam() },
      });
    }),
  );

/** Two services binding the SAME platform name; `web` requires it when `webRequires` is set. */
const sharedNestedSecretGraph = (webRequires = false) =>
  Load(
    appRoot('app', ({ provision }) => {
      const stripeKey = provision(variable.secret({ name: 'STRIPE_SECRET_KEY' }));
      provision(
        compute({
          name: 'web',
          deps: {},
          input: webRequires ? requiresSecrets('stripe') : anySchema,
          build,
        }),
        { id: 'web', input: { stripe: stripeKey } },
      );
      provision(compute({ name: 'ingest', deps: {}, input: anySchema, build }), {
        id: 'ingest',
        input: { stripe: { key: stripeKey } },
      });
    }),
  );

/** A literal-bound param never touches the platform — preflight must not check it. */
const literalParamGraph = () =>
  Load(
    module('app', ({ provision }) => {
      provision(compute({ name: 'web', deps: {}, build }), {
        id: 'web',
        params: { port: 3100 },
      });
    }),
  );

interface ReadValues {
  readonly configuration: AppConfiguration;
  readonly secrets: AppSecrets;
}

const NO_VALUES: ReadValues = { configuration: {}, secrets: {} };
let read: ReadValues = NO_VALUES;

/** Runs preflight with the app configuration and the app secrets `withValues` set, or empty ones. */
const preflightWith = async (
  input: Omit<PrismaCloudPreflightInput, 'configuration' | 'secrets'>,
  deps?: Parameters<typeof runPreflight>[1],
) => {
  let findings: PreflightFindings = { unset: [] };
  const payload = await runPreflight(
    {
      ...input,
      ...read,
      report: (check) => {
        findings = { unset: check.unset };
        input.report?.(check);
      },
    },
    deps,
  );
  return { ...payload, findings };
};

/** Sets the app configuration and the app secrets preflight reads for the duration of `fn`. */
async function withValues<T>(
  values: { readonly configuration?: AppConfiguration; readonly secrets?: AppSecrets },
  fn: () => Promise<T> | T,
): Promise<T> {
  read = { configuration: values.configuration ?? {}, secrets: values.secrets ?? {} };
  try {
    return await fn();
  } finally {
    read = NO_VALUES;
  }
}

const production = { container: fakeContainer('proj', undefined), environment: 'production' };
const preview = { container: fakeContainer('proj', 'br-1'), environment: 'pr-1' };

const failureOf = async (run: Promise<unknown>): Promise<string> => {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof Error)) throw new Error('expected preflight to fail');
  return error.message;
};

describe('the deploy check reads which variables the branch receives and sets none', () => {
  let state: FakeState;

  beforeEach(() => {
    state = emptyState();
  });

  describe.each([
    ['production', production, undefined],
    ['preview', preview, undefined],
    ['a custom group', preview, STAGING_GROUP],
  ] as const)('on a branch that receives %s', (_name, target, group) => {
    beforeEach(() => {
      if (group !== undefined) state.group = group;
    });

    test('a variable the branch receives is set', async () => {
      state.variables = [{ key: 'STRIPE_SECRET_KEY' }];

      const result = await preflightWith(
        { graph: requiredSecretGraph(), ...target },
        { client: fakeClient(state) },
      );

      expect(result.findings).toEqual({ unset: [] });
    });

    test('a variable the branch does not receive is missing', async () => {
      state.variables = [{ key: 'ANOTHER_KEY' }];

      const message = await failureOf(
        preflightWith({ graph: requiredSecretGraph(), ...target }, { client: fakeClient(state) }),
      );

      expect(message).toStartWith(
        'Deploy failed. 1 platform variable a service needs has no value:\n  - STRIPE_SECRET_KEY',
      );
    });

    test('a changed value is handed back with the time the platform reports, unchanged', async () => {
      state.variables = [{ key: 'STRIPE_SECRET_KEY', updatedAt: '2026-05-05T12:00:00.123Z' }];

      const { updatedAt } = await preflightWith(
        { graph: secretGraph(), ...target },
        { client: fakeClient(state) },
      );

      expect([...updatedAt]).toEqual([['STRIPE_SECRET_KEY', '2026-05-05T12:00:00.123Z']]);
    });
  });

  test('a variable set by an override on the branch is set, and its time is handed back', async () => {
    state.variables = [
      { key: 'STRIPE_SECRET_KEY', override: true, updatedAt: '2026-07-07T12:00:00.000Z' },
    ];

    const { updatedAt, findings } = await preflightWith(
      { graph: requiredSecretGraph(), ...preview },
      { client: fakeClient(state) },
    );

    expect(findings).toEqual({ unset: [] });
    expect([...updatedAt]).toEqual([['STRIPE_SECRET_KEY', '2026-07-07T12:00:00.000Z']]);
  });

  test('a variable the app does not declare has no time, and neither has a missing one', async () => {
    state.variables = [{ key: 'ANOTHER_KEY' }];

    const { updatedAt } = await preflightWith(
      { graph: secretGraph(), ...preview },
      { client: fakeClient(state) },
    );

    expect(updatedAt.size).toBe(0);
  });

  test('production asks about the default branch of the project', async () => {
    state.variables = [{ key: 'STRIPE_SECRET_KEY' }];

    await preflightWith({ graph: secretGraph(), ...production }, { client: fakeClient(state) });

    expect(state.reads).toEqual([VARIABLES_OF_DEFAULT_BRANCH]);
  });

  test('any other environment asks about its own branch', async () => {
    state.variables = [{ key: 'STRIPE_SECRET_KEY' }];

    await preflightWith({ graph: secretGraph(), ...preview }, { client: fakeClient(state) });

    expect(state.reads).toEqual(['/v1/branches/br-1/variables']);
  });

  test('asks once however many variables the app declares, and for the group only when one is missing', async () => {
    const names = Array.from({ length: 20 }, (_, index) => `KEY_${index}`);
    const graph = Load(
      appRoot('app', ({ provision }) => {
        provision(compute({ name: 'ingest', deps: {}, input: anySchema, build }), {
          id: 'ingest',
          input: Object.fromEntries(
            names.map((name) => [name.toLowerCase(), provision(variable.secret({ name }))]),
          ),
        });
      }),
    );
    state.variables = names.map((key) => ({ key }));
    await preflightWith({ graph, ...preview }, { client: fakeClient(state) });
    expect(state.reads).toEqual(['/v1/branches/br-1/variables']);

    state.reads = [];
    state.variables = [];
    await preflightWith({ graph, ...preview }, { client: fakeClient(state) });
    expect(state.reads).toEqual(['/v1/branches/br-1/variables', '/v1/branches/br-1']);
  });

  test('sets no platform variable, even when the app secrets hold a value for a missing name', async () => {
    await withValues({ secrets: { STRIPE_SECRET_KEY: 'sk_live_fill' } }, async () => {
      await preflightWith({ graph: secretGraph(), ...production }, { client: fakeClient(state) });
      await preflightWith(
        { graph: requiredSecretGraph(), ...preview },
        { client: fakeClient(state) },
      ).catch(() => undefined);
    });

    expect(state.reads.length).toBeGreaterThan(0);
    expect(state.writes).toEqual([]);
  });

  test('a required variable with no value fails in production, naming the reader and the one command', async () => {
    const message = await failureOf(
      preflightWith({ graph: requiredSecretGraph(), ...production }, { client: fakeClient(state) }),
    );

    expect(message).toBe(
      'Deploy failed. 1 platform variable a service needs has no value:\n' +
        '  - STRIPE_SECRET_KEY  (read by service "app.ingest", field "stripeKey")\n\n' +
        'Set it on the platform, then deploy again:\n' +
        "  - prisma project variable add 'STRIPE_SECRET_KEY=<value>' --project 'proj' --group 'production'",
    );
  });

  test('in any other environment the one command sets the variable for every preview, never for one branch', async () => {
    const message = await failureOf(
      preflightWith(
        {
          graph: requiredSecretGraph(),
          container: fakeContainer('proj', 'br-1'),
          environment: `it's "$HOME" x`,
        },
        { client: fakeClient(state) },
      ),
    );

    expect(message).toEndWith(
      'Set it on the platform, then deploy again:\n' +
        "  - prisma project variable add 'STRIPE_SECRET_KEY=<value>' --project 'proj' --group 'preview'",
    );
  });

  test('a variable with no value that nothing requires passes and is reported with its reader and commands', async () => {
    const result = await preflightWith(
      { graph: secretGraph(), ...preview },
      { client: fakeClient(state) },
    );

    expect(result.findings).toEqual({
      unset: [
        {
          name: 'STRIPE_SECRET_KEY',
          readers: [{ kind: 'field', service: 'app.ingest', path: 'stripeKey' }],
          commands: [
            "prisma project variable add 'STRIPE_SECRET_KEY=<value>' --project 'proj' --group 'preview'",
          ],
        },
      ],
    });
    expect(result.updatedAt.size).toBe(0);
  });

  test('production sets the variable for preview when its default branch receives the preview group', async () => {
    state.group = { id: 'preview', name: 'preview', class: 'preview' };

    const message = await failureOf(
      preflightWith({ graph: requiredSecretGraph(), ...production }, { client: fakeClient(state) }),
    );

    expect(state.reads[0]).toBe(VARIABLES_OF_DEFAULT_BRANCH);
    expect(message).toEndWith(
      "  - prisma project variable add 'STRIPE_SECRET_KEY=<value>' --project 'proj' --group 'preview'",
    );
  });

  describe('when the branch receives a custom group', () => {
    beforeEach(() => {
      state.group = STAGING_GROUP;
    });

    test('a missing variable fails the deploy, with the command that adds it to that group', async () => {
      const message = await failureOf(
        preflightWith({ graph: requiredSecretGraph(), ...preview }, { client: fakeClient(state) }),
      );

      expect(message).toBe(
        'Deploy failed. 1 platform variable a service needs has no value:\n' +
          '  - STRIPE_SECRET_KEY  (read by service "app.ingest", field "stripeKey")\n\n' +
          'Set it on the platform, then deploy again:\n' +
          "  - prisma project variable add 'STRIPE_SECRET_KEY=<value>' --project 'proj' --group 'staging'",
      );
    });

    test('each of several missing variables has its command', async () => {
      const graph = Load(
        appRoot('app', ({ provision }) => {
          provision(compute({ name: 'web', deps: {}, input: requiresSecrets('a', 'b'), build }), {
            id: 'web',
            input: {
              a: provision(variable.secret({ name: 'KEY_A' })),
              b: provision(variable.secret({ name: 'KEY_B' })),
            },
          });
        }),
      );

      expect(
        await failureOf(preflightWith({ graph, ...preview }, { client: fakeClient(state) })),
      ).toEndWith(
        'Set them on the platform, then deploy again:\n' +
          "  - prisma project variable add 'KEY_A=<value>' --project 'proj' --group 'staging'\n" +
          "  - prisma project variable add 'KEY_B=<value>' --project 'proj' --group 'staging'",
      );
    });

    test('a missing variable that nothing requires is reported with the same command', async () => {
      const { findings } = await preflightWith(
        { graph: secretGraph(), ...preview },
        { client: fakeClient(state) },
      );

      expect(findings.unset).toEqual([
        {
          name: 'STRIPE_SECRET_KEY',
          readers: [{ kind: 'field', service: 'app.ingest', path: 'stripeKey' }],
          commands: [
            "prisma project variable add 'STRIPE_SECRET_KEY=<value>' --project 'proj' --group 'staging'",
          ],
        },
      ]);
    });
  });

  test('a variable with a value is not a finding', async () => {
    state.variables = [{ key: 'STRIPE_SECRET_KEY' }];

    const result = await preflightWith(
      { graph: secretGraph(), ...production },
      { client: fakeClient(state) },
    );

    expect(result.findings).toEqual({ unset: [] });
  });

  test('reports how many names it checked with its findings, and nothing when it fails', async () => {
    const reports: PlatformVariableCheck[] = [];
    const run = (graph: ReturnType<typeof secretGraph>) =>
      preflightWith(
        { graph, ...production, report: (report) => reports.push(report) },
        { client: fakeClient(state) },
      );

    const first = await run(secretGraph());
    await run(requiredSecretGraph()).catch(() => undefined);
    state.variables = [{ key: 'STRIPE_SECRET_KEY' }];
    await run(secretGraph());

    expect(first.findings.unset.map((variable) => variable.name)).toEqual(['STRIPE_SECRET_KEY']);
    expect(reports).toEqual([
      { checked: 1, ...first.findings },
      { checked: 1, unset: [] },
    ]);
  });

  describe('variables of files assembly left out', () => {
    const leftOutOf = (...names: string[]) => ({
      'app.ingest': names.map((name) => ({ name, file: '.env' })),
    });

    test('one the branch lacks is reported with its file, its service and the command', async () => {
      const result = await preflightWith(
        { graph: noSecretGraph(), ...production, leftOutVariables: leftOutOf('MAIL_KEY') },
        { client: fakeClient(state) },
      );

      expect(result.findings.unset).toEqual([
        {
          name: 'MAIL_KEY',
          readers: [{ kind: 'left-out-file', service: 'app.ingest', file: '.env' }],
          commands: [
            "prisma project variable add 'MAIL_KEY=<value>' --project 'proj' --group 'production'",
          ],
        },
      ]);
      expect(result.findings.unset[0]?.readers.map(platformVariableReaderText)).toEqual([
        'set in ".env" of service "app.ingest", which the deploy does not upload',
      ]);
      expect(result.updatedAt.size).toBe(0);
      expect(result).not.toHaveProperty('leftOut');
    });

    test('ones the branch receives are not reported or refused, and their times are handed back for their service only', async () => {
      state.variables = [
        { key: 'MAIL_KEY' },
        { key: 'MANAGED', isManagedBySystem: true },
        { key: 'API_URL' },
        { key: templateVariableMarkerKey('API_URL') },
      ];

      const result = await preflightWith(
        {
          graph: noSecretGraph(),
          ...production,
          leftOutVariables: leftOutOf('MAIL_KEY', 'MANAGED', 'API_URL'),
        },
        { client: fakeClient(state) },
      );

      expect(result).toEqual({
        updatedAt: new Map(),
        leftOut: {
          'app.ingest': {
            MAIL_KEY: DEFAULT_UPDATED_AT,
            MANAGED: DEFAULT_UPDATED_AT,
            API_URL: DEFAULT_UPDATED_AT,
          },
        },
        findings: { unset: [] },
      });
      expect(state.reads).toEqual([VARIABLES_OF_DEFAULT_BRANCH]);
    });

    test('names boot or Composer sets are not looked up', async () => {
      const result = await preflightWith(
        {
          graph: noSecretGraph(),
          ...production,
          leftOutVariables: leftOutOf('PORT', 'HOST', 'COMPOSER_INPUT'),
        },
        { client: fakeClient(state) },
      );

      expect(result.findings).toEqual({ unset: [] });
      expect(state.reads).toEqual([]);
    });

    test('a database URL the branch lacks is reported with advice and no command', async () => {
      const result = await preflightWith(
        {
          graph: noSecretGraph(),
          ...production,
          leftOutVariables: leftOutOf('DATABASE_URL', 'DATABASE_URL_POOLED'),
        },
        { client: fakeClient(state) },
      );

      const advice =
        'If your app declares its database, the service gets the URL from that, and you can ignore this. Otherwise set it to the URL of the database this environment should use, not a development one.';
      const readers = [{ kind: 'left-out-file' as const, service: 'app.ingest', file: '.env' }];
      expect(result.findings.unset).toEqual([
        { name: 'DATABASE_URL', readers, commands: [], advice },
        { name: 'DATABASE_URL_POOLED', readers, commands: [], advice },
      ]);
    });

    test('a database URL that Prisma Cloud manages on the branch is not reported', async () => {
      state.variables = [{ key: 'DATABASE_URL', isManagedBySystem: true }];

      const result = await preflightWith(
        { graph: noSecretGraph(), ...production, leftOutVariables: leftOutOf('DATABASE_URL') },
        { client: fakeClient(state) },
      );

      expect(result.findings).toEqual({ unset: [] });
    });

    test('no piece of a value in a real env file reaches the findings or their text', async () => {
      const app = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-env-file-'));
      try {
        const pieces = [
          'plantedFirstLine',
          'c2VjcmV0LXRhaWw',
          'JBSWY3DPEHPK3PXP',
          'sk-live_abc-DEF',
        ];
        const [first, base64, base32, token] = pieces;
        fs.mkdirSync(path.join(app, 'dist'));
        fs.writeFileSync(path.join(app, 'service.ts'), 'export default {};');
        fs.writeFileSync(path.join(app, 'dist', 'server.js'), '');
        fs.writeFileSync(
          path.join(app, 'dist', '.env'),
          `PRIVATE_KEY=${first}\n${base64}=="\n${base64}=,\n${base32}====\n${token}=foo\n`,
        );
        const bundle = await assemble({
          address: 'app.ingest',
          cwd: app,
          configDirectory: app,
          build: node({
            module: pathToFileURL(path.join(app, 'service.ts')).href,
            dir: 'dist',
            entry: 'server.js',
          }),
        });

        const { findings } = await preflightWith(
          {
            graph: noSecretGraph(),
            ...production,
            leftOutVariables: { 'app.ingest': bundle.leftOutVariables ?? [] },
          },
          { client: fakeClient(state) },
        );

        expect(findings.unset.map((variable) => variable.name)).toEqual(['PRIVATE_KEY']);
        const text = findings.unset
          .flatMap((variable) => variable.readers.map(platformVariableReaderText))
          .join('\n');
        for (const piece of pieces) {
          expect(JSON.stringify(findings)).not.toContain(piece);
          expect(text).not.toContain(piece);
        }
      } finally {
        fs.rmSync(app, { recursive: true, force: true });
      }
    });

    test('one the app also declares is one finding with both readers, and counts once', async () => {
      const reports: PlatformVariableCheck[] = [];
      const result = await preflightWith(
        {
          graph: secretGraph(),
          ...production,
          leftOutVariables: leftOutOf('STRIPE_SECRET_KEY'),
          report: (check) => reports.push(check),
        },
        { client: fakeClient(state) },
      );

      expect(result.findings.unset.map((variable) => variable.readers)).toEqual([
        [
          { kind: 'field', service: 'app.ingest', path: 'stripeKey' },
          { kind: 'left-out-file', service: 'app.ingest', file: '.env' },
        ],
      ]);
      expect(reports.map((check) => check.checked)).toEqual([1]);
    });

    test('a required declared one still fails the deploy, and the error lists the others', async () => {
      const message = await failureOf(
        preflightWith(
          {
            graph: requiredSecretGraph(),
            ...production,
            leftOutVariables: leftOutOf('STRIPE_SECRET_KEY', 'MAIL_KEY'),
          },
          { client: fakeClient(state) },
        ),
      );

      expect(message).toStartWith(
        'Deploy failed. 1 platform variable a service needs has no value:\n' +
          '  - STRIPE_SECRET_KEY  (read by service "app.ingest", field "stripeKey"; set in ".env" of service "app.ingest", which the deploy does not upload)\n',
      );
      expect(message).toEndWith(
        '1 more platform variable has no value, but no service requires it:\n' +
          '  - MAIL_KEY  (set in ".env" of service "app.ingest", which the deploy does not upload)',
      );
    });
  });

  test('a graph with no platform variable makes no platform call and returns nothing', async () => {
    const result = await preflightWith(
      { graph: noSecretGraph(), ...production },
      { client: fakeClient(state) },
    );

    expect(state.reads).toEqual([]);
    expect(result).toEqual({ updatedAt: new Map(), findings: { unset: [] } });
  });

  test('a value Composer generates needs no platform check', async () => {
    await preflightWith({ graph: generatedGraph(), ...production }, { client: fakeClient(state) });

    expect(state.reads).toEqual([]);
  });

  test('the same platform name bound by two services is one finding, and the finding names both readers', async () => {
    const result = await preflightWith(
      { graph: sharedNestedSecretGraph(), ...production },
      { client: fakeClient(state) },
    );

    expect(result.findings.unset).toHaveLength(1);
    expect(result.findings.unset[0]?.readers).toEqual([
      { kind: 'field', service: 'app.web', path: 'stripe' },
      { kind: 'field', service: 'app.ingest', path: 'stripe.key' },
    ]);
  });

  test('a name one of two readers requires fails, and the error names both readers', async () => {
    const message = await failureOf(
      preflightWith(
        { graph: sharedNestedSecretGraph(true), ...production },
        { client: fakeClient(state) },
      ),
    );

    expect(message).toContain(
      '  - STRIPE_SECRET_KEY  (read by service "app.web", field "stripe"; read by service "app.ingest", field "stripe.key")',
    );
  });

  test('when the schema needs at least one of several unset variables but none alone, the error says so', async () => {
    const graph = Load(
      appRoot('app', ({ provision }) => {
        provision(compute({ name: 'billing', deps: {}, input: requiresOneOf('a', 'b'), build }), {
          id: 'billing',
          input: {
            a: provision(variable.secret({ name: 'KEY_A' })),
            b: provision(variable.secret({ name: 'KEY_B' })),
          },
        });
      }),
    );

    const message = await failureOf(
      preflightWith({ graph, ...production }, { client: fakeClient(state) }),
    );

    expect(message).toStartWith(
      'Deploy failed. 2 platform variables a service needs have no value:\n' +
        '  - at least one of KEY_A, KEY_B  (service "app.billing" needs at least one of them: one of a, b is required)\n\n' +
        'Set them on the platform, then deploy again:\n',
    );
  });

  test('only the variables whose absence alone fails the schema are required, and the error lists the others apart', async () => {
    const graph = Load(
      appRoot('app', ({ provision }) => {
        provision(
          compute({ name: 'billing', deps: {}, input: requiresSecrets('stripeKey'), build }),
          {
            id: 'billing',
            input: {
              stripeKey: provision(variable.secret({ name: 'STRIPE_SECRET_KEY' })),
              webhookSecret: provision(variable.secret({ name: 'STRIPE_WEBHOOK_SECRET' })),
            },
          },
        );
      }),
    );

    const message = await failureOf(
      preflightWith({ graph, ...production }, { client: fakeClient(state) }),
    );

    expect(message).toBe(
      'Deploy failed. 1 platform variable a service needs has no value:\n' +
        '  - STRIPE_SECRET_KEY  (read by service "app.billing", field "stripeKey")\n\n' +
        'Set it on the platform, then deploy again:\n' +
        "  - prisma project variable add 'STRIPE_SECRET_KEY=<value>' --project 'proj' --group 'production'\n\n" +
        '1 more platform variable has no value, but no service requires it:\n' +
        '  - STRIPE_WEBHOOK_SECRET  (read by service "app.billing", field "webhookSecret")',
    );
  });

  test('a variable in an array position with no value is required, whatever the schema says', async () => {
    const graph = Load(
      appRoot('app', ({ provision }) => {
        provision(compute({ name: 'ingest', deps: {}, input: anySchema, build }), {
          id: 'ingest',
          input: { keys: [provision(variable.secret({ name: 'KEY_A' }))] },
        });
      }),
    );

    const message = await failureOf(
      preflightWith({ graph, ...production }, { client: fakeClient(state) }),
    );

    expect(message).toContain(
      '  - KEY_A  (read by service "app.ingest", field "keys.0")\n' +
        '      required by service "app.ingest": an array position reads it, and an array position cannot be left out\n',
    );
  });

  test('an input that fails with every variable present is an invalid input, never blamed on a variable', async () => {
    const message = await failureOf(
      preflightWith(
        { graph: secretGraph(neverSchema), ...production },
        { client: fakeClient(state) },
      ),
    );

    expect(message).toStartWith('invalid input for service "app.ingest"');
    expect(message).toContain('region is required');
    expect(message).not.toContain('platform variable a service needs');
  });

  test('a variable Prisma Cloud manages itself fails the deploy, naming the variable', async () => {
    state.variables = [{ key: 'STRIPE_SECRET_KEY', isManagedBySystem: true }];

    const message = await failureOf(
      preflightWith({ graph: secretGraph(), ...preview }, { client: fakeClient(state) }),
    );

    expect(message).toContain(
      '"STRIPE_SECRET_KEY" is a platform variable that Prisma Cloud manages itself',
    );
  });

  test('a variable Prisma Cloud manages that the app does not declare changes nothing', async () => {
    state.variables = [{ key: 'STRIPE_SECRET_KEY' }, { key: 'MANAGED', isManagedBySystem: true }];

    await preflightWith({ graph: secretGraph(), ...preview }, { client: fakeClient(state) });
  });

  test('a literal-bound param never reaches the platform — no calls at all', async () => {
    await preflightWith(
      { graph: literalParamGraph(), ...production },
      { client: fakeClient(state) },
    );

    expect(state.reads).toEqual([]);
  });

  test("a secret a service receives through a module's input is named as read by the service", async () => {
    const mail = module(
      'mail',
      { input: type({ key: secretString() }) },
      ({ input, provision }) => {
        provision(compute({ name: 'sender', deps: {}, input: requiresSecrets('key'), build }), {
          id: 'sender',
          input: { key: input.key },
        });
      },
    );
    const graph = Load(
      appRoot('app', ({ provision }) => {
        provision(mail, { input: { key: provision(variable.secret({ name: 'MAIL_KEY' })) } });
      }),
    );

    const message = await failureOf(
      preflightWith({ graph, ...production }, { client: fakeClient(state) }),
    );

    expect(message).toContain('  - MAIL_KEY  (read by service "app.mail.sender", field "key")');
  });

  test('a value in the app secrets or the shell does not satisfy a required variable', async () => {
    process.env['STRIPE_SECRET_KEY'] = 'shell';
    try {
      const message = await withValues({ secrets: { STRIPE_SECRET_KEY: 'pool' } }, () =>
        failureOf(
          preflightWith(
            { graph: requiredSecretGraph(), ...production },
            { client: fakeClient(state) },
          ),
        ),
      );
      expect(message).toStartWith(
        'Deploy failed. 1 platform variable a service needs has no value',
      );
    } finally {
      delete process.env['STRIPE_SECRET_KEY'];
    }
  });

  test('no value appears in what preflight hands back or in its error', async () => {
    const sentinel = 'sk_live_SENTINEL';
    const result = await withValues({ secrets: { STRIPE_SECRET_KEY: sentinel } }, () =>
      preflightWith({ graph: secretGraph(), ...preview }, { client: fakeClient(state) }),
    );
    const message = await withValues({ secrets: { STRIPE_SECRET_KEY: sentinel } }, () =>
      failureOf(
        preflightWith({ graph: requiredSecretGraph(), ...preview }, { client: fakeClient(state) }),
      ),
    );

    expect(JSON.stringify({ ...result, updatedAt: [...result.updatedAt] })).not.toContain(sentinel);
    expect(message).not.toContain(sentinel);
  });
});

/** Answers with exactly the status and body given, so the real client reads them. */
describe('when Prisma Cloud does not answer with the list', () => {
  const answers = new Map<string, () => Response>();
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      asked.push(`${request.method} ${pathname}`);
      return answers.get(pathname)?.() ?? new Response('no such route', { status: 418 });
    },
  });
  const envBefore = {
    PRISMA_SERVICE_TOKEN: process.env['PRISMA_SERVICE_TOKEN'],
    PRISMA_API_URL: process.env['PRISMA_API_URL'],
  };

  beforeAll(() => {
    process.env['PRISMA_SERVICE_TOKEN'] = 'test-token';
    process.env['PRISMA_API_URL'] = server.url.origin;
  });
  beforeEach(() => {
    answers.clear();
    asked.length = 0;
  });
  afterAll(async () => {
    for (const [name, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await server.stop(true);
  });

  const VARIABLES = '/v1/branches/br-1/variables';
  const BRANCH = '/v1/branches/br-1';
  const COULD_NOT_CHECK =
    'Deploy failed. Composer could not check which variables the branch "br-1" receives: ';
  const noVariables = () =>
    Response.json({ data: [], pagination: { nextCursor: null, hasMore: false } });
  const failure = () => failureOf(preflightWith({ graph: secretGraph(), ...preview }));

  test.each([
    [401, { error: { code: 'unauthorized', message: 'Invalid token' } }],
    [404, { error: { code: 'not-found', message: 'Branch not found' } }],
    [500, { error: { code: 'internal', message: 'boom' } }],
  ])(
    'HTTP %d stops the deploy, naming the call and the branch, with no other lookup',
    async (status, body) => {
      answers.set(VARIABLES, () => Response.json(body, { status }));

      expect(await failure()).toBe(
        `${COULD_NOT_CHECK}GET ${VARIABLES} answered HTTP ${status} with ${JSON.stringify(body)}.`,
      );
      expect(asked).toEqual([`GET ${VARIABLES}`]);
    },
  );

  test.each([200, 500])('HTTP %d with no body stops the deploy', async (status) => {
    answers.set(
      VARIABLES,
      () => new Response(null, { status, headers: { 'Content-Length': '0' } }),
    );

    expect(await failure()).toBe(
      `${COULD_NOT_CHECK}GET ${VARIABLES} answered HTTP ${status} with no body.`,
    );
  });

  test('a body that is not JSON stops the deploy, and the cause is kept', async () => {
    answers.set(VARIABLES, () => new Response('<html>Maintenance</html>'));

    const error = await preflightWith({ graph: secretGraph(), ...preview }).catch(
      (e: unknown) => e,
    );

    if (!(error instanceof Error)) throw new Error('expected preflight to fail');
    expect(error.message).toStartWith(`${COULD_NOT_CHECK}GET ${VARIABLES} failed: `);
    expect(error.cause).toBeInstanceOf(Error);
    expect(asked).toEqual([`GET ${VARIABLES}`]);
  });

  test('an answer with more pages stops the deploy instead of reporting set variables as missing', async () => {
    answers.set(VARIABLES, () =>
      Response.json({ data: [], pagination: { nextCursor: 'c1', hasMore: true } }),
    );

    expect(await failure()).toBe(
      `${COULD_NOT_CHECK}GET ${VARIABLES} answered with only the first page of a list, and this version of Composer reads one page. Upgrade Composer, then deploy again.`,
    );
    expect(asked).toEqual([`GET ${VARIABLES}`]);
  });

  test('a failed read of the group a missing variable belongs in stops the deploy too', async () => {
    answers.set(VARIABLES, noVariables);
    answers.set(BRANCH, () => Response.json({ error: { code: 'internal' } }, { status: 500 }));

    expect(await failure()).toBe(
      `${COULD_NOT_CHECK}GET ${BRANCH} answered HTTP 500 with {"error":{"code":"internal"}}.`,
    );
  });
});

describe('preflight names', () => {
  test('a secret source that is not a platform variable fails preflight, naming the place and the service', async () => {
    const graph = Load(
      module('app', ({ provision }) => {
        provision(compute({ name: 'web', deps: {}, input: anySchema, build }), {
          id: 'web',
          input: { stripe: { key: secretSource('STRIPE_SECRET_KEY') } },
        });
      }),
    );

    expect(
      await failureOf(
        preflightWith({ graph, ...production }, { client: fakeClient(emptyState()) }),
      ),
    ).toBe(
      'input key "stripe.key" of service "app.web" is bound to a source that is not a platform variable. Provision variable() or variable.secret() from @prisma/composer-prisma-cloud in the app root and pass its value down.',
    );
  });

  test("a secret node's value and its ArkType copy are one name to check", () => {
    const key = secretVariable('STRIPE_SECRET_KEY');

    expect(inputVariableNames({ a: key, b: copyOf(key) }, 'app.web')).toEqual([
      { name: 'STRIPE_SECRET_KEY', secret: true },
    ]);
  });
});

describe('the deploy check of platform variable nodes', () => {
  let state: FakeState;

  beforeEach(() => {
    state = emptyState();
  });

  const commands = (name: string) => [
    `prisma project variable add '${name}=<value>' --project 'proj' --group 'production'`,
  ];

  const mailGraph = (schema: StandardSchemaV1<unknown, unknown>) =>
    Load(
      appRoot('shop', ({ provision }) => {
        const from = provision(variable({ name: 'EMAIL_FROM' }));
        const key = provision(variable.secret({ name: 'EMAIL_KEY' }));
        provision(compute({ name: 'mail', deps: {}, input: schema, build }), {
          input: { from, key },
        });
      }),
    );

  test('a required unset plain node fails the deploy, naming it and its reader', async () => {
    state.variables = [{ key: 'EMAIL_KEY' }];

    const message = await failureOf(
      preflightWith(
        { graph: mailGraph(requiresOneOf('from')), ...production },
        { client: fakeClient(state) },
      ),
    );

    expect(message).toContain('  - EMAIL_FROM  (read by service "shop.mail", field "from")');
    expect(message).not.toContain('EMAIL_KEY');
  });

  test('a required unset secret node fails the deploy', async () => {
    state.variables = [{ key: 'EMAIL_FROM' }];

    const message = await failureOf(
      preflightWith(
        { graph: mailGraph(requiresSecrets('key')), ...production },
        { client: fakeClient(state) },
      ),
    );

    expect(message).toContain('  - EMAIL_KEY  (read by service "shop.mail", field "key")');
  });

  test('an optional unset node is reported, never required', async () => {
    const result = await preflightWith(
      { graph: mailGraph(anySchema), ...production },
      { client: fakeClient(state) },
    );

    expect(result.findings.unset).toEqual([
      {
        name: 'EMAIL_FROM',
        readers: [{ kind: 'field', service: 'shop.mail', path: 'from' }],
        commands: commands('EMAIL_FROM'),
      },
      {
        name: 'EMAIL_KEY',
        readers: [{ kind: 'field', service: 'shop.mail', path: 'key' }],
        commands: commands('EMAIL_KEY'),
      },
    ]);
  });

  test('a node with a value passes and the time it last changed is handed back', async () => {
    state.variables = [{ key: 'EMAIL_FROM' }, { key: 'EMAIL_KEY' }];

    const result = await preflightWith(
      { graph: mailGraph(requiresSecrets('key')), ...production },
      { client: fakeClient(state) },
    );

    expect(result.findings.unset).toEqual([]);
    expect([...result.updatedAt.keys()].sort()).toEqual(['EMAIL_FROM', 'EMAIL_KEY']);
  });

  test('an unread plain node, an unread secret node and a secret node only a module receives are each listed once, named by their node', async () => {
    const mail = module('mail', { input: type({ key: secretString() }) }, () => {});
    const graph = Load(
      appRoot('shop', ({ provision }) => {
        provision(variable({ name: 'UNREAD_FROM' }));
        provision(variable.secret({ name: 'UNREAD_KEY' }));
        const key = provision(variable.secret({ name: 'MAIL_KEY' }));
        provision(mail, { input: { key } });
      }),
    );

    const result = await preflightWith({ graph, ...production }, { client: fakeClient(state) });

    expect(result.findings.unset).toEqual([
      {
        name: 'MAIL_KEY',
        readers: [{ kind: 'unread', node: 'shop.mailKey' }],
        commands: commands('MAIL_KEY'),
      },
      {
        name: 'UNREAD_FROM',
        readers: [{ kind: 'unread', node: 'shop.unreadFrom' }],
        commands: commands('UNREAD_FROM'),
      },
      {
        name: 'UNREAD_KEY',
        readers: [{ kind: 'unread', node: 'shop.unreadKey' }],
        commands: commands('UNREAD_KEY'),
      },
    ]);
    expect(result.findings.unset[1]?.readers.map(platformVariableReaderText)).toEqual([
      'named by resource "shop.unreadFrom", read by no service',
    ]);
  });

  test('a node bound to a plain field through a cast fails as an invalid input that names the variable', async () => {
    const graph = Load(
      appRoot('shop', ({ provision }) => {
        const from = provision(variable({ name: 'EMAIL_FROM' }));
        const key = provision(variable.secret({ name: 'EMAIL_KEY' }));
        provision(
          compute({
            name: 'mail',
            deps: {},
            input: type({ from: 'string', key: secretString() }),
            build,
          }),
          { input: { from: from as unknown as string, key } },
        );
      }),
    );

    const message = await failureOf(
      preflightWith({ graph, ...production }, { client: fakeClient(state) }),
    );

    expect(message).toStartWith('invalid input for service "shop.mail": ');
    expect(message).toEndWith('\nThe field "from" reads the platform variable "EMAIL_FROM".');
  });

  test('a schema that needs one of several unset variables gets one line naming them all, and no line naming a field', async () => {
    const needsOne: StandardSchemaV1<unknown, unknown> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value) => {
          const record = typeof value === 'object' && value !== null ? value : {};
          return 'from' in record || 'key' in record
            ? { value }
            : { issues: [{ message: 'need from or key', path: ['from'] }] };
        },
      },
    };

    const message = await failureOf(
      preflightWith({ graph: mailGraph(needsOne), ...production }, { client: fakeClient(state) }),
    );

    expect(message).toContain(
      '  - at least one of EMAIL_FROM, EMAIL_KEY  (service "shop.mail" needs at least one of them: need from or key)',
    );
    expect(message).not.toContain('reads the platform variable');
  });

  test('a planted secret under a secret node appears in neither the findings, their rendered readers, nor the error', async () => {
    const planted = 'Zq7Xw9Vb3kLm2Rt';
    const hold = { secrets: { EMAIL_KEY: planted }, configuration: { EMAIL_KEY: planted } };
    const result = await withValues(hold, () =>
      preflightWith({ graph: mailGraph(anySchema), ...production }, { client: fakeClient(state) }),
    );
    const message = await withValues(hold, () =>
      failureOf(
        preflightWith(
          { graph: mailGraph(requiresSecrets('key')), ...production },
          { client: fakeClient(state) },
        ),
      ),
    );

    const rendered = result.findings.unset
      .flatMap((variable) => variable.readers.map(platformVariableReaderText))
      .join('\n');
    for (const text of [JSON.stringify(result.findings), rendered, message]) {
      for (let start = 0; start + 4 <= planted.length; start += 1) {
        expect(text).not.toContain(planted.slice(start, start + 4));
      }
    }
  });
});

describe("preflight identifies Composer on the caller's client", () => {
  test("every read through the caller's client carries Composer's headers", async () => {
    const state = emptyState();
    const headersSeen: unknown[] = [];
    const fake = fakeClient(state);
    const caller = {
      ...fake,
      GET: async (path: string, init: { headers?: unknown }) => {
        headersSeen.push(init.headers);
        return fake.GET(path as never, init as never);
      },
    } as unknown as ManagementApiClient;

    await preflightWith({
      graph: secretGraph(),
      ...production,
      credentials: { workspaceId: undefined, client: caller },
    });

    expect(headersSeen).toHaveLength(2);
    for (const headers of headersSeen) {
      expect(headers).toMatchObject({
        'x-prisma-client-name': 'composer',
        'x-prisma-client-version': expect.stringMatching(/^\d+\.\d+\.\d+/),
      });
    }
  });
});

describe('runPreflight — a URL variable a template Service writes', () => {
  const shopGraph = () => {
    const { app } = config('shop', {
      api: service({ install: 'npm ci', build: 'npm run build', start: 'node server.js' }),
    });
    if (app === undefined) throw new Error('config() returned no app');
    return Load(app);
  };
  let state: FakeState;

  beforeEach(() => {
    state = emptyState();
  });

  test('passes when the user, Prisma Cloud or an older Composer set API_URL on the branch: the deploy leaves it alone', async () => {
    for (const variables of [
      [],
      [{ key: 'API_URL' }],
      [{ key: 'API_URL', isManagedBySystem: true }],
      [{ key: 'API_URL' }, { key: 'COMPOSER__OWNS_API_URL' }],
    ]) {
      state.variables = variables;
      await preflightWith({ graph: shopGraph(), ...production }, { client: fakeClient(state) });
    }
    state.variables = [{ key: 'API_URL', override: true }];
    await preflightWith({ graph: shopGraph(), ...preview }, { client: fakeClient(state) });

    expect(state.writes).toEqual([]);
  });

  const codeGraph = () =>
    Load(
      appRoot('shop', ({ provision }) => {
        const apiUrl = provision(variable({ name: 'API_URL' }));
        provision(compute({ name: 'web', deps: {}, input: anySchema, build }), {
          input: { apiUrl },
        });
      }),
    );

  test('after moving to code, stops a deploy that reads API_URL while Composer still owns it', async () => {
    state.variables = [{ key: 'API_URL' }, { key: 'COMPOSER__OWNS_API_URL' }];

    const error = await preflightWith(
      { graph: codeGraph(), ...production },
      { client: fakeClient(state) },
    ).catch((e: unknown) => e);

    expect(String(error)).toContain(
      'This app reads API_URL as a platform variable, but Composer wrote that variable for a template Service that this app no longer has',
    );
    expect(String(error)).toContain(
      "prisma project env delete 'COMPOSER__OWNS_API_URL' --project 'proj' --role production",
    );
    expect(state.writes).toEqual([]);
  });

  test('after moving to code, stops a preview deploy too, and names the branch in the commands that delete', async () => {
    state.variables = [
      { key: 'API_URL', override: true },
      { key: 'COMPOSER__OWNS_API_URL', override: true },
    ];

    const error = await preflightWith(
      { graph: codeGraph(), ...preview },
      { client: fakeClient(state) },
    ).catch((e: unknown) => e);

    expect(String(error)).toContain(
      "prisma project env delete 'API_URL' --project 'proj' --branch 'pr-1'",
    );
    expect(String(error)).toContain(
      "prisma project env delete 'COMPOSER__OWNS_API_URL' --project 'proj' --branch 'pr-1'",
    );
    expect(String(error)).not.toContain('--role preview');
  });

  test("after moving to code, passes once API_URL is the user's own", async () => {
    state.variables = [{ key: 'API_URL' }];

    await preflightWith({ graph: codeGraph(), ...production }, { client: fakeClient(state) });
  });
});

describe("runPreflight — a template database's and bucket's variables", () => {
  const shopGraph = () => {
    const { app } = config('shop', {
      database: prismaPostgres(),
      uploads: bucket(),
      api: service({ install: 'npm ci', build: 'npm run build', start: 'node server.js' }),
    });
    if (app === undefined) throw new Error('config() returned no app');
    return Load(app);
  };
  let state: FakeState;

  beforeEach(() => {
    state = emptyState();
  });

  test('passes when the user, or Prisma Cloud, already set a name they use', async () => {
    state.variables = [
      { key: 'DATABASE_URL', isManagedBySystem: true },
      { key: 'DATABASE_URL_POOLED', isManagedBySystem: true },
      { key: 'UPLOADS_BUCKET' },
    ];

    await preflightWith({ graph: shopGraph(), ...production }, { client: fakeClient(state) });

    expect(state.writes).toEqual([]);
  });
});
