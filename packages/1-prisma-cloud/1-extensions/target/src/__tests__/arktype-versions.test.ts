import { describe, expect, test } from 'bun:test';
import {
  appRoot,
  Load,
  type RunnableServiceNode,
  service,
  type ValueResourceNode,
} from '@internal/core';
import { field, secretString } from '@internal/foundation/arktype';
import { SecretBox } from '@internal/foundation/secret';
import { readDocument } from '@internal/input-document';
import { contract, makeClient, rpc, serve } from '@internal/service-rpc';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { type as arkType2 } from 'arktype';
import { type as newest2 } from 'arktype-2';
import { type as lowest2 } from 'arktype-2-lowest';
import { type as newest3 } from 'arktype-3';
import { type as lowest3 } from 'arktype-3-lowest';
import { type PlainVariableValue, variable } from '../platform-variable.ts';
import { serializeInput } from '../serializer.ts';

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};

const mailer = (input: StandardSchemaV1) =>
  service({
    name: 'mailer',
    extension: '@prisma/composer-prisma-cloud',
    type: 'compute',
    inputs: {},
    params: {},
    input,
    build,
  });

function provisioned<T>(node: ValueResourceNode<PlainVariableValue<T>>): PlainVariableValue<T> {
  let value: PlainVariableValue<T> | undefined;
  Load(
    appRoot('values', ({ provision }) => {
      value = provision(node);
    }),
  );
  if (value === undefined) throw new Error('the root did not provision the variable');
  return value;
}

const boot = (document: string | undefined, env: Record<string, string>) =>
  readDocument(JSON.parse(document ?? ''), { variable: (name) => env[name], secret: (t) => t })
    .value;

const versions = [
  { version: 'the lowest ArkType 2', type: lowest2 as unknown as typeof arkType2, major: 2 },
  { version: 'the newest ArkType 2', type: newest2 as unknown as typeof arkType2, major: 2 },
  { version: 'the lowest ArkType 3', type: lowest3 as unknown as typeof arkType2, major: 3 },
  { version: 'the newest ArkType 3', type: newest3 as unknown as typeof arkType2, major: 3 },
];

describe.each(versions)('$version', ({ type, major }) => {
  test("a variable's schema types the text that a wrapped field reads at boot", () => {
    const smtp = type({ host: 'string', port: 'number' });
    const node = mailer(
      type({ port: field(type('number')), mode: field(type("'a' | 'b'")), smtp: field(smtp) }),
    );
    const row = serializeInput(node, 'shop.mailer', {
      port: provisioned(variable({ name: 'SMTP_PORT', schema: type('number') })),
      mode: provisioned(variable({ name: 'MODE', schema: type("'a' | 'b'") })),
      smtp: provisioned(variable({ name: 'SMTP', schema: smtp })),
    });
    expect(
      boot(row?.value, { SMTP_PORT: '587', MODE: 'b', SMTP: '{"host":"h","port":25}' }),
    ).toEqual({ port: 587, mode: 'b', smtp: { host: 'h', port: 25 } });
  });

  test('a variable refuses a transform, a default and a mix of text and other values', () => {
    const declare = (schema: ReturnType<typeof type>) => () =>
      variable({ name: 'SMTP_PORT', schema: schema as never });
    const changes = 'gives a different type from the one it takes';
    expect(declare(type('string.numeric.parse') as never)).toThrow(changes);
    expect(declare(type({ port: 'number = 587' }) as never)).toThrow(changes);
    expect(declare(type('string | number') as never)).toThrow('accepts both text and other values');
  });

  test("a refused input names each field, and never holds a secret's text", () => {
    const node = mailer(type({ from: field(type('string')), host: 'string', key: secretString() }));
    const refused = () => serializeInput(node, 'shop.mailer', { from: 3, host: 4, key: 'sk_live' });
    const messages =
      major === 2
        ? ['from must be a string (was a number)', 'host must be a string (was a number)']
        : ['from: must be a string', 'host: must be a string'];
    for (const message of messages) expect(refused).toThrow(message);
    expect(refused).toThrow(
      `key${major === 2 ? '' : ':'} must be a SecretString box — bind this field to a secret (was a string)`,
    );
    expect(refused).not.toThrow('sk_live');
  });

  test('a secret box keeps its value', () => {
    const key = new SecretBox('sk_live');
    const result = type({ key: secretString() })['~standard'].validate({ key });
    expect(result).toEqual({ value: { key } });
  });

  test('a contract checks a call, and its refusal names the field', async () => {
    const auth = contract({
      verify: rpc({ input: type({ token: 'string' }), output: type({ ok: 'boolean' }) }),
    });
    const node = service({
      name: 'auth',
      extension: 'test/pack',
      type: 'fake/rpc-test',
      inputs: {},
      params: {},
      build,
      expose: { rpc: auth },
    });
    const handler = serve(
      { ...node, load: () => ({}) } as unknown as RunnableServiceNode<
        typeof node.inputs,
        typeof node.params,
        { rpc: typeof auth }
      >,
      { rpc: { verify: async ({ token }) => ({ ok: token === 'good' }) } },
    );
    const client = makeClient(auth, 'http://auth.internal', { fetch: handler });
    expect(await client.verify({ token: 'good' })).toEqual({ ok: true });

    const response = await handler(
      new Request('http://auth.internal/rpc/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'k' },
        body: JSON.stringify({ token: 1 }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      major === 2 ? 'token must be a string (was a number)' : 'token: must be a string',
    );
  });
});
