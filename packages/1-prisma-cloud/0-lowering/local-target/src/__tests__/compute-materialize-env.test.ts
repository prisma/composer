import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readDocument } from '@internal/input-document';
import { envStore } from '../app-files.ts';
import { devServerEnv, processEnv } from '../compute.ts';

const NAMES = ['STRIPE_SECRET_KEY', 'APP_ORIGIN'];
let devDir: string;
let scope: { devDir: string; app: string; environment: string };

beforeEach(() => {
  devDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-target-materialize-env-'));
  scope = { devDir, app: 'shop', environment: 'dev' };
});

afterEach(() => {
  fs.rmSync(devDir, { recursive: true, force: true });
  for (const name of NAMES) delete process.env[name];
});

async function writeRows(rows: Record<string, string>): Promise<void> {
  await envStore(scope).update(() => rows);
}

test('each service gets the current values of only the variables its own rows point at', async () => {
  await writeRows({
    COMPOSER_BILLING_INPUT: JSON.stringify({
      stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
      nested: [{ origin: { $platform: { name: 'APP_ORIGIN', secret: true } } }],
    }),
    COMPOSER_MAILER_INPUT: JSON.stringify({
      key: { $platform: { name: 'MAILER_KEY', secret: true } },
    }),
  });
  const secrets = {
    STRIPE_SECRET_KEY: 'sk_test_1',
    APP_ORIGIN: 'http://localhost:3000',
    MAILER_KEY: 'mk_1',
    UNRELATED_SECRET: 'not for any service',
  };

  const billing = await devServerEnv(scope, 'billing', 4000, {
    configuration: {},
    secrets: secrets,
  });
  const mailer = await devServerEnv(scope, 'mailer', 4001, {
    configuration: {},
    secrets: secrets,
  });

  expect(billing['STRIPE_SECRET_KEY']).toBe('sk_test_1');
  expect(billing['APP_ORIGIN']).toBe('http://localhost:3000');
  expect(billing['MAILER_KEY']).toBeUndefined();
  expect(mailer['MAILER_KEY']).toBe('mk_1');
  expect(mailer['STRIPE_SECRET_KEY']).toBeUndefined();
  expect(billing['UNRELATED_SECRET']).toBeUndefined();
});

test('a value changed in the app secrets reaches the service on the next materialization', async () => {
  await writeRows({
    COMPOSER_BILLING_INPUT: JSON.stringify({
      stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
    }),
  });
  await devServerEnv(scope, 'billing', 4000, {
    configuration: {},
    secrets: { STRIPE_SECRET_KEY: 'sk_test_old' },
  });

  const billing = await devServerEnv(scope, 'billing', 4000, {
    configuration: {},
    secrets: { STRIPE_SECRET_KEY: 'sk_test_new' },
  });

  expect(billing['STRIPE_SECRET_KEY']).toBe('sk_test_new');
});

test('a platform variable that is unset or empty is not given to the service', async () => {
  await writeRows({
    COMPOSER_BILLING_INPUT: JSON.stringify({
      stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
      mailer: { $platform: { name: 'MAILER_KEY', secret: true } },
    }),
  });

  const billing = await devServerEnv(scope, 'billing', 4000, {
    configuration: {},
    secrets: { MAILER_KEY: '' },
  });

  expect('STRIPE_SECRET_KEY' in billing).toBe(false);
  expect('MAILER_KEY' in billing).toBe(false);
});

test('a dev server takes its secrets from the app secrets and its plain platform variables from their texts, never the shell', async () => {
  await writeRows({
    COMPOSER_BILLING_INPUT: JSON.stringify({
      stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
      origin: { $platform: { name: 'APP_ORIGIN' } },
    }),
  });
  process.env['STRIPE_SECRET_KEY'] = 'shell';
  process.env['APP_ORIGIN'] = 'shell';

  const billing = await devServerEnv(scope, 'billing', 4000, {
    configuration: { APP_ORIGIN: 'https://pool.example' },
    secrets: { STRIPE_SECRET_KEY: 'sk_pool' },
  });

  expect(billing['STRIPE_SECRET_KEY']).toBe('sk_pool');
  expect(billing['APP_ORIGIN']).toBe('https://pool.example');
});

test('a plain platform variable whose value is not text is left out', async () => {
  await writeRows({
    COMPOSER_WEB_INPUT: JSON.stringify({ origin: { $platform: { name: 'APP_ORIGIN' } } }),
  });

  const web = await devServerEnv(scope, 'web', 4000, {
    configuration: { APP_ORIGIN: { host: 'x' } },
    secrets: {},
  });

  expect('APP_ORIGIN' in web).toBe(false);
});

test('a dev server reads a typed variable from its env.json document, schema included, and decodes the same text', async () => {
  const document = JSON.stringify({
    port: { $platform: { name: 'SMTP_PORT', schema: { type: 'number' } } },
  });
  await writeRows({ COMPOSER_MAILER_INPUT: document });

  const mailer = await devServerEnv(scope, 'mailer', 4000, {
    configuration: { SMTP_PORT: '587' },
    secrets: {},
  });

  expect(mailer['SMTP_PORT']).toBe('587');
  const input = mailer['COMPOSER_MAILER_INPUT'] ?? '';
  expect(
    readDocument(JSON.parse(input), { variable: (name) => mailer[name], secret: (text) => text })
      .value,
  ).toEqual({ port: 587 });
});

test("a service that runs its artifact gets a typed variable's text, and decodes it by the artifact document's schema", () => {
  const inputDocument = {
    port: { $platform: { name: 'SMTP_PORT', schema: { type: 'number' } } },
  };

  const mailer = processEnv('mailer', 4000, {}, inputDocument, {
    configuration: { SMTP_PORT: '587' },
    secrets: {},
  });

  expect(mailer['SMTP_PORT']).toBe('587');
  expect('COMPOSER_MAILER_INPUT' in mailer).toBe(false);
  expect(
    readDocument(inputDocument, { variable: (name) => mailer[name], secret: (text) => text }).value,
  ).toEqual({ port: 587 });
});

test("a service gets its variables, its own port, and the platform variables its artifact's input document names", () => {
  const inputDocument = {
    stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
    origin: { $platform: { name: 'APP_ORIGIN' } },
  };

  const {
    PATH: _path,
    HOME: _home,
    ...web
  } = processEnv(
    'web',
    4000,
    { COMPOSER_WEB_PORT: '3000', API_URL: 'http://localhost:4001' },
    inputDocument,
    {
      configuration: { APP_ORIGIN: 'http://localhost:3000', UNREAD_NAME: 'not read' },
      secrets: { STRIPE_SECRET_KEY: 'sk_test_1', MAILER_KEY: 'mk_1' },
    },
  );

  expect(web).toEqual({
    COMPOSER_WEB_PORT: '4000',
    API_URL: 'http://localhost:4001',
    APP_ORIGIN: 'http://localhost:3000',
    STRIPE_SECRET_KEY: 'sk_test_1',
  });
});
