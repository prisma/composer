import { describe, expect, test } from 'bun:test';
import {
  appRoot,
  isSecretPointer,
  isSecretString,
  Load,
  module,
  paramSource,
  SecretBox,
  type ServiceNode,
  secretSource,
  service,
} from '@internal/core';
import { field, secretString } from '@internal/foundation/arktype';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { type } from 'arktype';
import { generatedParam, serviceOrigin } from '../param.ts';
import { variable } from '../platform-variable.ts';
import {
  assertDistinctPointerNames,
  inputKey,
  readInput,
  resolveInputBinding,
  serializeInput,
} from '../serializer.ts';
import { plainVariable, secretVariable } from './variable-values.ts';

/** An ArkType copy of `value`: a transform elsewhere in the schema makes ArkType copy its whole input. */
const copyOf = <T>(value: T): T => {
  const out = type({ value: 'object', n: 'string.integer.parse' })({ value, n: '1' });
  if (out instanceof type.errors) throw new Error(out.summary);
  return out.value as T;
};

const SECRET_BOX: unique symbol = Symbol.for('prisma:secret-box') as never;

/** What another installed copy of Composer makes: another class, whose instances carry the same registered brand. */
class SecondCopysSecretBox {
  readonly [SECRET_BOX] = true;
}

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};

const svc = (schema: StandardSchemaV1) =>
  service({
    name: 'web',
    extension: '@prisma/composer-prisma-cloud',
    type: 'compute',
    inputs: {},
    params: {},
    input: schema,
    build,
  });

async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T> | T): Promise<T> {
  const previous = new Map(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('resolveInputBinding — the recursive descent (ADR-0042)', () => {
  test('classifies literals and platform variable leaves, nested objects and arrays included', () => {
    const fromShell = plainVariable('SHELL_VALUE');
    const secretly = secretVariable('STRIPE_SECRET_KEY');
    const { resolved, absent } = resolveInputBinding(
      {
        plain: 'value',
        count: 3,
        enabled: true,
        nothing: null,
        list: ['a', 'b'],
        nested: { fromShell, secretly },
      },
      'shop.web',
    );

    const out = resolved as Record<string, unknown>;
    expect(out['plain']).toBe('value');
    expect(out['count']).toBe(3);
    expect(out['enabled']).toBe(true);
    expect(out['nothing']).toBeNull();
    expect(out['list']).toEqual(['a', 'b']);
    const nested = out['nested'] as Record<string, unknown>;
    expect(nested['fromShell']).toBe(fromShell);
    expect(nested['secretly']).toBe(secretly);
    expect(absent).toEqual([]);
  });

  test('a param source that is not a platform variable is refused, naming the place and the service', () => {
    expect(() =>
      resolveInputBinding({ nested: { greeting: paramSource('G') } }, 'shop.web'),
    ).toThrow(
      'input key "nested.greeting" of service "shop.web" is bound to a source that is not a platform variable. Provision variable() or variable.secret() from @prisma/composer-prisma-cloud in the app root and pass its value down.',
    );
  });

  test('a secret source that is not a platform variable is refused when the document is written', () => {
    expect(() =>
      serializeInput(svc(type({ key: secretString() })), 'shop.web', { key: secretSource('KEY') }),
    ).toThrow(
      'input key "key" of service "shop.web" is bound to a source that is not a platform variable. Provision variable() or variable.secret() from @prisma/composer-prisma-cloud in the app root and pass its value down.',
    );
  });

  test('an array position whose platform variable has no value fails, naming the variable', () => {
    expect(() =>
      resolveInputBinding({ list: [secretVariable('UNSET_SECRET')] }, 'shop.web', {
        absentVariables: new Set(['UNSET_SECRET']),
      }),
    ).toThrow(
      'input key "list.0" of service "shop.web" reads the platform variable "UNSET_SECRET", which has no value. An array position cannot be left out: set the variable, or bind a literal.',
    );
  });

  test("a SecretBox in the binding is refused, naming the place and the service and never the secret's text", () => {
    expect(() => resolveInputBinding({ key: new SecretBox('sk_live_oops') }, 'shop.web')).toThrow(
      'input key "key" of service "shop.web" holds a value that is not plain data (a non-plain object). ' +
        "A binding holds literals and values known only at boot, such as a platform variable node's value. " +
        "A secret's value, such as a SecretBox, never belongs in a binding: provision " +
        "variable.secret({ name: 'NAME' }) in the app root and bind its value instead.",
    );
  });
});

describe('serializeInput — validate with pointers in place, serialize the validated output', () => {
  const conditional = type({ stripeEnabled: 'false' }).or({
    stripeEnabled: 'true',
    stripeKey: secretString(),
  });

  test('discriminated-union conditionality passes with the satisfied arm (secret pointers in place)', () => {
    const row = serializeInput(svc(conditional), 'web', {
      stripeEnabled: true,
      stripeKey: secretVariable('STRIPE_SECRET_KEY'),
    });
    expect(row?.key).toBe('COMPOSER_WEB_INPUT');
    expect(JSON.parse(row?.value ?? '')).toEqual({
      stripeEnabled: true,
      stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
    });
  });

  test('the deploy writes a marker for a secret whose variable is unset', () => {
    const row = serializeInput(svc(conditional), 'web', {
      stripeEnabled: true,
      stripeKey: secretVariable('STRIPE_SECRET_KEY'),
    });
    expect(JSON.parse(row?.value ?? '')).toEqual({
      stripeEnabled: true,
      stripeKey: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
    });
  });

  test('a secret named absent is left out of the document', () => {
    const optional = type({ 'stripeKey?': secretString() });
    const row = serializeInput(
      svc(optional),
      'web',
      { stripeKey: secretVariable('STRIPE_SECRET_KEY') },
      { absentVariables: new Set(['STRIPE_SECRET_KEY']) },
    );
    expect(JSON.parse(row?.value ?? '')).toEqual({});
  });

  test('the off arm needs no secret — the key is simply not bound', () => {
    const row = serializeInput(svc(conditional), 'web', { stripeEnabled: false });
    expect(JSON.parse(row?.value ?? '')).toEqual({ stripeEnabled: false });
  });

  test('an async schema fails at deploy with an error naming the service', () => {
    const asyncSchema: StandardSchemaV1 = {
      '~standard': { version: 1, vendor: 'test', validate: async (value) => ({ value }) },
    };
    expect(() => serializeInput(svc(asyncSchema), 'web', {})).toThrow(
      /^invalid input for service "web": config param schema validation must be synchronous/,
    );
  });

  test('the on arm with a MISSING secret fails at deploy with the schema library’s own error', () => {
    expect(() => serializeInput(svc(conditional), 'web', { stripeEnabled: true })).toThrow(
      /invalid input for service "web"/,
    );
  });

  test('a literal where the schema wants a SecretString fails at deploy, with the note on values known only at boot', () => {
    let message = '';
    try {
      serializeInput(svc(conditional), 'web', {
        stripeEnabled: true,
        stripeKey: 'sk_live_in_plain_config',
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe(
      'invalid input for service "web": config param validation failed: stripeKey must be a SecretString box — bind this field to a secret (was a string)\n' +
        "At deploy, the schema sees each value known only at boot, a platform secret included, as a pointer to a variable on the platform, never its value. A failure on a secret field means the binding and the schema disagree on whether it is a secret, or the schema checks the secret's content, which it cannot see at deploy.",
    );
  });

  test('a secret node where the schema wants a plain string fails the same way', () => {
    const schema = type({ url: 'string' });
    expect(() =>
      serializeInput(svc(schema), 'web', { url: secretVariable('NOT_ACTUALLY_SECRET') }),
    ).toThrow(/invalid input for service "web"/);
  });

  test('the document is DEFAULTS-APPLIED — the validated output is serialized, not the raw binding', () => {
    const schema = type({ greeting: 'string', 'retries?': 'number' }).pipe((v) => ({
      retries: 1,
      ...v,
    }));
    const row = serializeInput(svc(schema), 'web', { greeting: 'hello' });
    expect(JSON.parse(row?.value ?? '')).toEqual({ greeting: 'hello', retries: 1 });
  });

  test('a planted secret under a secret node never appears in the document, even when the deploy shell holds it', async () => {
    const planted = 'Zq7Xw9Vb3kLm2Rt';
    const stripeKey = secretVariable('STRIPE_SECRET_KEY');
    const row = await withEnv({ STRIPE_SECRET_KEY: planted }, () =>
      serializeInput(svc(conditional), 'web', { stripeEnabled: true, stripeKey }),
    );
    for (let start = 0; start + 4 <= planted.length; start += 1) {
      expect(JSON.stringify(row)).not.toContain(planted.slice(start, start + 4));
    }
    expect(row?.value).toContain('"$platform":{"name":"STRIPE_SECRET_KEY","secret":true}');
  });

  test('a schema that mints its own SecretBox (a default) is rejected — no platform var stands behind it', () => {
    const schema = type({ greeting: 'string' }).pipe((v) => ({
      ...v,
      injected: new SecretBox('made-up'),
    }));
    expect(() => serializeInput(svc(schema), 'web', { greeting: 'hi' })).toThrow(
      'input key "injected" of service "web" validated to a SecretString that the binding did not supply. A schema\'s default or transform cannot create a secret, because no platform variable holds it. Provision variable.secret({ name: \'NAME\' }) in the app root and bind its value to the field.',
    );
  });

  test('a secret box made by a second installed copy of Composer is refused in the same words', () => {
    const minting = type({ greeting: 'string' }).pipe((v) => ({
      ...v,
      injected: new SecondCopysSecretBox(),
    }));
    expect(() => serializeInput(svc(minting), 'web', { greeting: 'hi' })).toThrow(
      'input key "injected" of service "web" validated to a SecretString that the binding did not supply.',
    );
  });

  test('a service with no input schema serializes nothing; a stray binding is a loud invariant error', () => {
    const plain = service({
      name: 'plain',
      extension: '@prisma/composer-prisma-cloud',
      type: 'compute',
      inputs: {},
      params: {},
      build,
    });
    expect(serializeInput(plain, 'plain', undefined)).toBeUndefined();
    expect(() => serializeInput(plain, 'plain', {})).toThrow(/declares no input schema/);
  });

  test('a declared schema with no recorded binding is a loud invariant error', () => {
    expect(() => serializeInput(svc(conditional), 'web', undefined)).toThrow(
      /no recorded input binding/,
    );
  });
});

describe('user keys spelled like a marker round-trip (ADR-0042)', () => {
  const anySchema: StandardSchemaV1<unknown, unknown> = {
    '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
  };

  test('a user key "$platform" or "$$platform" gains one "$" on write and loses it on read, and "$secret" is written as it is', async () => {
    const binding = {
      real: secretVariable('REAL_SECRET'),
      forged: { $platform: { name: 'NOT_A_MARKER', secret: true } },
      doubled: { $$platform: 'ALSO_NOT' },
      old: { $secret: 'OLD_USER_KEY' },
    };
    const row = serializeInput(svc(anySchema), 'web', binding);
    expect(row?.value).toContain('"$$platform":{"name":"NOT_A_MARKER","secret":true}');
    expect(row?.value).toContain('"$$$platform":"ALSO_NOT"');
    expect(row?.value).toContain('"$secret":"OLD_USER_KEY"');
    expect(row?.value).toContain('"real":{"$platform":{"name":"REAL_SECRET","secret":true}}');
    expect(row?.markers).toEqual([
      { name: 'REAL_SECRET', path: 'real', secret: true, inArray: false },
    ]);

    const node = svc(anySchema);
    const value = await withEnv(
      { [inputKey('')]: row?.value ?? '', REAL_SECRET: 'sk_live_real' },
      () => readInput(node, '') as Record<string, unknown>,
    );
    expect((value['real'] as SecretBox<string>).expose()).toBe('sk_live_real');
    expect(value['forged']).toEqual({ $platform: { name: 'NOT_A_MARKER', secret: true } });
    expect(value['doubled']).toEqual({ $$platform: 'ALSO_NOT' });
    expect(value['old']).toEqual({ $secret: 'OLD_USER_KEY' });
  });
});

describe('readInput — the boot half', () => {
  const conditional = type({ stripeEnabled: 'false' }).or({
    stripeEnabled: 'true',
    stripeKey: secretString(),
  });

  test('deploy → boot round trip: document → boxes → validated object', async () => {
    const node = svc(conditional);
    const row = serializeInput(node, 'web', {
      stripeEnabled: true,
      stripeKey: secretVariable('STRIPE_SECRET_KEY'),
    });
    const value = await withEnv(
      { [inputKey('')]: row?.value ?? '', STRIPE_SECRET_KEY: 'sk_live_boot' },
      () => readInput(node, '') as { stripeEnabled: boolean; stripeKey?: SecretBox<unknown> },
    );
    expect(value.stripeEnabled).toBe(true);
    expect(value.stripeKey?.expose()).toBe('sk_live_boot');
    expect(String(value.stripeKey)).toBe('[REDACTED]');
  });

  test('a required secret whose variable is unset fails the schema, and the error ends with its name', async () => {
    const node = svc(conditional);
    await withEnv(
      {
        [inputKey('')]:
          '{"stripeEnabled":true,"stripeKey":{"$platform":{"name":"UNSET_SECRET_VAR","secret":true}}}',
      },
      () => {
        expect(() => readInput(node, '')).toThrow(
          /^The input of service "web" \(environment variable COMPOSER_INPUT\) is invalid: .*\(platform variables with no value: UNSET_SECRET_VAR\)$/,
        );
      },
    );
  });

  test('an optional secret whose variable is unset or empty is left out, and the service boots', async () => {
    const node = svc(type({ greeting: 'string', 'apiKey?': secretString() }));
    const document =
      '{"greeting":"hi","apiKey":{"$platform":{"name":"OPTIONAL_SECRET_VAR","secret":true}}}';
    const unset = await withEnv({ [inputKey('')]: document }, () => readInput(node, ''));
    expect(unset).toEqual({ greeting: 'hi' });
    const empty = await withEnv({ [inputKey('')]: document, OPTIONAL_SECRET_VAR: '' }, () =>
      readInput(node, ''),
    );
    expect(empty).toEqual({ greeting: 'hi' });
  });

  test('a secret whose variable has text is a secret box of that text', async () => {
    const node = svc(type({ apiKey: secretString() }));
    const value = await withEnv(
      {
        [inputKey('')]: '{"apiKey":{"$platform":{"name":"PRESENT_SECRET_VAR","secret":true}}}',
        PRESENT_SECRET_VAR: 'abc',
      },
      () => readInput(node, '') as { apiKey: SecretBox<string> },
    );
    expect(value.apiKey).toBeInstanceOf(SecretBox);
    expect(value.apiKey.expose()).toBe('abc');
  });

  test('a marker in an array position whose variable is unset fails boot naming the variable and the path', async () => {
    const node = svc(type({ keys: secretString().array() }));
    await withEnv(
      {
        [inputKey('')]: '{"keys":[{"$platform":{"name":"ARRAY_SECRET_VAR","secret":true}}]}',
      },
      () => {
        expect(() => readInput(node, '')).toThrow(
          'The input field "keys.0" reads the platform variable "ARRAY_SECRET_VAR", which has no value. An array position cannot be left out: set "ARRAY_SECRET_VAR" with prisma project variable add.',
        );
      },
    );
  });

  test('no part of a secret planted in a value appears in any boot error', async () => {
    const planted = 'Zq7Xw9Vb3kLm2Rt';
    const document =
      '{"count":"x","apiKey":{"$platform":{"name":"PLANTED_SECRET_VAR","secret":true}},"missing":{"$platform":{"name":"PLANTED_UNSET_VAR","secret":true}}}';
    const messages: string[] = [];
    const capture = (schema: StandardSchemaV1) =>
      withEnv({ [inputKey('')]: document, PLANTED_SECRET_VAR: planted }, () => {
        try {
          readInput(svc(schema), '');
        } catch (error) {
          messages.push((error as Error).message);
        }
      });
    await capture(type({ count: 'number', apiKey: secretString(), missing: secretString() }));
    await capture(type({ count: 'string', apiKey: 'string', missing: secretString() }));
    await capture(type({ count: 'string', apiKey: 'number' }));
    expect(messages).toHaveLength(3);
    for (const message of messages) {
      expect(message).toContain('platform variables with no value: PLANTED_UNSET_VAR');
      for (let start = 0; start + 4 <= planted.length; start += 1) {
        expect(message).not.toContain(planted.slice(start, start + 4));
      }
    }
  });

  test('a boot document failing validation is loud, naming the row', async () => {
    const node = svc(conditional);
    await withEnv({ [inputKey('')]: '{"stripeEnabled":true}' }, () => {
      expect(() => readInput(node, '')).toThrow(
        /The input of service "web" \(environment variable COMPOSER_INPUT\) is invalid/,
      );
    });
  });

  test('a malformed document row fails naming the env key, not a bare SyntaxError', async () => {
    const node = svc(conditional);
    await withEnv({ [inputKey('')]: '{not valid json' }, () => {
      expect(() => readInput(node, '')).toThrow(
        /input document is not valid JSON \(env COMPOSER_INPUT\)/,
      );
    });
  });
});

describe('resolveInputBinding — generated leaves (ADR-0041)', () => {
  test('a redacted generated leaf stays in place as its pointer and records the generated list', () => {
    const secret = generatedParam();
    const { resolved, generated } = resolveInputBinding({ secret }, 'web');
    expect((resolved as Record<string, unknown>)['secret']).toBe(secret);
    expect(generated).toEqual([
      { varName: 'COMPOSER_WEB_SECRET_GENERATED', bytes: 32, redacted: true, path: 'secret' },
    ]);
  });

  test('a non-redacted generated leaf stays in place as its pointer', () => {
    const token = generatedParam({ redacted: false, bytes: 16 });
    const { resolved, generated } = resolveInputBinding({ token }, 'web');
    expect((resolved as Record<string, unknown>)['token']).toBe(token);
    expect(generated).toEqual([
      { varName: 'COMPOSER_WEB_TOKEN_GENERATED', bytes: 16, redacted: false, path: 'token' },
    ]);
  });

  test('the var name is address- and path-scoped, even for a nested leaf', () => {
    const { generated } = resolveInputBinding({ auth: { signing: generatedParam() } }, 'api');
    expect(generated[0]?.varName).toBe('COMPOSER_API_AUTH_SIGNING_GENERATED');
    expect(generated[0]?.path).toBe('auth.signing');
  });
});

describe('serializeInput — generated leaves become $generated pointers (ADR-0041)', () => {
  test('a redacted leaf (secretString schema) serializes to a $generated pointer + records the leaf', () => {
    const row = serializeInput(svc(type({ secret: secretString() })), 'web', {
      secret: generatedParam(),
    });
    expect(JSON.parse(row?.value ?? '')).toEqual({
      secret: { $generated: 'COMPOSER_WEB_SECRET_GENERATED', redacted: true },
    });
    expect(row?.generated).toEqual([
      { varName: 'COMPOSER_WEB_SECRET_GENERATED', bytes: 32, redacted: true, path: 'secret' },
    ]);
  });

  test('a non-redacted leaf (wrapped string field) also serializes to a $generated pointer', () => {
    const row = serializeInput(svc(type({ token: field(type('string')) })), 'web', {
      token: generatedParam({ redacted: false, bytes: 16 }),
    });
    expect(JSON.parse(row?.value ?? '')).toEqual({
      token: { $generated: 'COMPOSER_WEB_TOKEN_GENERATED', redacted: false },
    });
    expect(row?.generated[0]?.redacted).toBe(false);
  });

  test('the pointer prints; the value lives in state, never in the document', () => {
    const row = serializeInput(svc(type({ secret: secretString() })), 'web', {
      secret: generatedParam(),
    });
    expect(row?.value).toContain('"$generated":"COMPOSER_WEB_SECRET_GENERATED"');
  });

  test('deploy → boot round trip: a redacted generated leaf hydrates to a box exposing the provisioned value', async () => {
    const node = svc(type({ secret: secretString() }));
    const row = serializeInput(node, 'web', { secret: generatedParam() });
    const value = await withEnv(
      { [inputKey('')]: row?.value ?? '', COMPOSER_WEB_SECRET_GENERATED: 'generated-value-xyz' },
      () => readInput(node, '') as { secret: SecretBox<string> },
    );
    expect(value.secret.expose()).toBe('generated-value-xyz');
    expect(String(value.secret)).toBe('[REDACTED]');
  });

  test('deploy → boot round trip: a non-redacted generated leaf hydrates to a PLAIN STRING, not a box', async () => {
    const node = svc(type({ token: field(type('string')) }));
    const row = serializeInput(node, 'web', { token: generatedParam({ redacted: false }) });
    const value = await withEnv(
      { [inputKey('')]: row?.value ?? '', COMPOSER_WEB_TOKEN_GENERATED: 'plain-generated-value' },
      () => readInput(node, '') as { token: string },
    );
    // The facet on the pointer drives this: a box here would fail the wrapped
    // `string` schema field — the exact case uniform-boxing would have broken.
    expect(value.token).toBe('plain-generated-value');
    expect(value.token).not.toBeInstanceOf(SecretBox);
  });

  test('a missing generated variable at boot fails, naming the variable and telling the user to deploy again', async () => {
    const node = svc(type({ secret: secretString() }));
    await withEnv(
      {
        [inputKey('')]: '{"secret":{"$generated":"COMPOSER_WEB_SECRET_GENERATED","redacted":true}}',
      },
      () => {
        expect(() => readInput(node, '')).toThrow(
          /The variable "COMPOSER_WEB_SECRET_GENERATED" on the platform, which the deploy writes, has no value. Deploy again./,
        );
      },
    );
  });
});

describe('the reserved $generated key — user data round-trips (ADR-0041)', () => {
  const anySchema: StandardSchemaV1<unknown, unknown> = {
    '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
  };

  test('a user object containing "$generated" (and "$$generated") is escaped on write and unescaped on read', async () => {
    const binding = {
      real: generatedParam(),
      forged: { $generated: 'NOT_A_POINTER' },
      doubled: { $$generated: 'ALSO_NOT' },
    };
    const row = serializeInput(svc(anySchema), 'web', binding);
    // On the wire the user keys carry one extra "$"; only the framework's own
    // pointer keeps the single-"$" marker.
    expect(row?.value).toContain('"$$generated":"NOT_A_POINTER"');
    expect(row?.value).toContain('"$$$generated":"ALSO_NOT"');
    expect(row?.value).toContain(
      '"real":{"$generated":"COMPOSER_WEB_REAL_GENERATED","redacted":true}',
    );

    const node = svc(anySchema);
    const value = await withEnv(
      { [inputKey('')]: row?.value ?? '', COMPOSER_WEB_REAL_GENERATED: 'gen-real' },
      () => readInput(node, '') as Record<string, unknown>,
    );
    expect((value['real'] as SecretBox<string>).expose()).toBe('gen-real');
    expect(value['forged']).toEqual({ $generated: 'NOT_A_POINTER' });
    expect(value['doubled']).toEqual({ $$generated: 'ALSO_NOT' });
  });
});

describe('distinct names for generated variables only (ADR-0041)', () => {
  test('two fields that read the same platform variable are two reads of one variable', () => {
    const row = serializeInput(svc(type({ a: secretString(), b: secretString() })), 'web', {
      a: secretVariable('SHARED'),
      b: secretVariable('SHARED'),
    });
    expect(JSON.parse(row?.value ?? '')).toEqual({
      a: { $platform: { name: 'SHARED', secret: true } },
      b: { $platform: { name: 'SHARED', secret: true } },
    });
    expect(row?.markers).toEqual([
      { name: 'SHARED', path: 'a', secret: true, inArray: false },
      { name: 'SHARED', path: 'b', secret: true, inArray: false },
    ]);
  });

  test('two generated leaves whose paths normalize to the same var collide (generated/generated)', () => {
    expect(() =>
      resolveInputBinding({ token: generatedParam(), Token: generatedParam() }, 'web'),
    ).toThrow(/both resolve to the generated variable "COMPOSER_WEB_TOKEN_GENERATED"/);
  });

  test('the check names both input paths', () => {
    expect(() =>
      assertDistinctPointerNames(
        [
          { path: 'first', varName: 'COMPOSER_WEB_SECRET_GENERATED' },
          { path: 'second', varName: 'composer_web_secret_generated' },
        ],
        'web',
      ),
    ).toThrow(/input paths "first" and "second"/);
  });

  test('a secret leaf and a generated leaf with distinct names do NOT collide', () => {
    const sec = secretVariable('MY_SECRET');
    const { resolved, generated } = resolveInputBinding({ sec, gen: generatedParam() }, 'web');
    expect(generated).toHaveLength(1);
    expect((resolved as Record<string, unknown>)['sec']).toBe(sec);
  });
});

describe('a secret forwarded through a module input', () => {
  test("a secret forwarded through a module's input serializes to its $platform marker", () => {
    const email = module(
      'email',
      { input: type({ from: 'string', key: secretString() }) },
      ({ input, provision }) => {
        provision(svc(type({ from: 'string', key: secretString() })), {
          input: { from: input.from, key: input.key },
        });
      },
    );
    const graph = Load(
      appRoot('shop', ({ provision }) => {
        const key = provision(variable.secret({ name: 'EMAIL_KEY' }));
        provision(email, { input: { from: 'shop@example.com', key } });
      }),
    );
    const address = graph.inputBindings[0]?.serviceAddress ?? '';
    const node = graph.nodes.find((entry) => entry.id === address)?.node as ServiceNode;

    const row = serializeInput(node, address, graph.inputBindings[0]?.binding);

    expect(JSON.parse(row?.value ?? '')).toEqual({
      from: 'shop@example.com',
      key: { $platform: { name: 'EMAIL_KEY', secret: true } },
    });
  });

  test("an object field passed on as a service's whole binding serializes with its pointers", () => {
    const smtp = type({ user: field(type('string')), password: secretString() });
    const email = module('email', { input: type({ smtp }) }, ({ input, provision }) => {
      provision(svc(smtp), { input: input.smtp });
    });
    const graph = Load(
      appRoot('shop', ({ provision }) => {
        const password = provision(variable.secret({ name: 'SMTP_PASSWORD' }));
        provision(email, { input: { smtp: { user: serviceOrigin('shop.web'), password } } });
      }),
    );
    const node = graph.nodes.find((entry) => entry.id === 'shop.email.web')?.node as ServiceNode;

    const row = serializeInput(node, 'shop.email.web', graph.inputBindings[0]?.binding);

    expect(JSON.parse(row?.value ?? '')).toEqual({
      user: { $generated: 'COMPOSER_SHOP_EMAIL_WEB_USER_GENERATED', redacted: false },
      password: { $platform: { name: 'SMTP_PASSWORD', secret: true } },
    });
  });
});

describe('an ArkType schema with a morph', () => {
  test('a secret field beside an ArkType morph is refused at deploy, naming the copied secret', () => {
    expect(() =>
      serializeInput(svc(type({ key: secretString(), name: 'string.trim' })), 'web', {
        key: secretVariable('KEY'),
        name: ' shop ',
      }),
    ).toThrow(
      'input key "key" of service "web" validated to a copy of its secret, and the copy has lost ' +
        "the secret's value: the schema copies its input (for example an ArkType morph elsewhere " +
        'in the schema), so the service would fail to read the secret at boot. Move the transform ' +
        'into the service code, or keep the schema free of transforms.',
    );
  });
});

describe('a source forwarded through a module input', () => {
  const forwarded = (schema: StandardSchemaV1, binding: Record<string, unknown>) => {
    const login = module('login', { input: schema }, ({ input, provision }) => {
      const fields = input as never as Record<string, unknown>;
      provision(svc(schema), {
        input: Object.fromEntries(Object.keys(binding).map((key) => [key, fields[key]])) as never,
      });
    });
    const graph = Load(
      module('shop', ({ provision }) => {
        provision(login, { input: binding as never });
      }),
    );
    const node = graph.nodes.find((entry) => entry.id === 'shop.login.web')?.node as ServiceNode;
    return serializeInput(node, 'shop.login.web', graph.inputBindings[0]?.binding);
  };

  test("serviceOrigin() forwarded through a module's input serializes to its origin pointer", () => {
    const row = forwarded(type({ baseUrl: field(type('string')) }), {
      baseUrl: serviceOrigin('shop.web'),
    });

    expect(JSON.parse(row?.value ?? '')).toEqual({
      baseUrl: { $generated: 'COMPOSER_SHOP_LOGIN_WEB_BASEURL_GENERATED', redacted: false },
    });
    expect(row?.generated[0]?.origin).toBe('shop.web');
  });

  test("a redacted generatedParam() forwarded through a module's secretString() field serializes to its generated pointer", () => {
    const row = forwarded(type({ secret: secretString() }), { secret: generatedParam() });

    expect(JSON.parse(row?.value ?? '')).toEqual({
      secret: { $generated: 'COMPOSER_SHOP_LOGIN_WEB_SECRET_GENERATED', redacted: true },
    });
  });
});

describe('an ArkType copy of a source', () => {
  test("a copy of a secret node's value serializes to its $platform marker", () => {
    const row = serializeInput(svc(type({ key: secretString() })), 'web', {
      key: copyOf(secretVariable('STRIPE_SECRET_KEY')),
    });

    expect(JSON.parse(row?.value ?? '')).toEqual({
      key: { $platform: { name: 'STRIPE_SECRET_KEY', secret: true } },
    });
  });

  test('a copy of serviceOrigin() serializes to its $generated pointer', () => {
    const row = serializeInput(svc(type({ base: field(type('string')) })), 'web', {
      base: copyOf(serviceOrigin('shop.web')),
    });

    expect(JSON.parse(row?.value ?? '')).toEqual({
      base: { $generated: 'COMPOSER_WEB_BASE_GENERATED', redacted: false },
    });
    expect(row?.generated[0]?.origin).toBe('shop.web');
  });

  test('a copy of a redacted generatedParam() serializes to its $generated pointer', () => {
    const row = serializeInput(svc(type({ secret: secretString() })), 'web', {
      secret: copyOf(generatedParam()),
    });

    expect(JSON.parse(row?.value ?? '')).toEqual({
      secret: { $generated: 'COMPOSER_WEB_SECRET_GENERATED', redacted: true },
    });
  });
});

describe('schemas see pointers at deploy', () => {
  const recording = (seen: unknown[]): StandardSchemaV1<unknown, unknown> => ({
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => {
        seen.push(value);
        return { value };
      },
    },
  });
  const returning = (output: (value: Record<string, unknown>) => unknown): StandardSchemaV1 => ({
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => ({ value: output(value as Record<string, unknown>) }),
    },
  });

  test("a plain field bound to serviceOrigin() fails at deploy with the plain field's message", () => {
    expect(() =>
      serializeInput(svc(type({ base: 'string' })), 'web', { base: serviceOrigin('shop.web') }),
    ).toThrow(
      'invalid input for service "web": config param validation failed: base must be a string (was an object)',
    );
  });

  test('a secret node bound to a wrapped text field fails at deploy', () => {
    expect(() =>
      serializeInput(svc(type({ from: field(type('string')) })), 'web', {
        from: secretVariable('KEY'),
      }),
    ).toThrow(
      'invalid input for service "web": config param validation failed: from must be a string (was an object)',
    );
  });

  test('a plain generatedParam() bound to a secretString() field fails, saying it is not a secret', () => {
    expect(() =>
      serializeInput(svc(type({ secret: secretString() })), 'web', {
        secret: generatedParam({ redacted: false }),
      }),
    ).toThrow(
      'invalid input for service "web": config param validation failed: secret must be a SecretString box — bind this field to a secret (was a value known only at boot that is not a secret)',
    );
  });

  test('a pointer the schema copies is still written as its marker', () => {
    const row = serializeInput(
      svc(type({ base: field(type('string')), n: 'string.integer.parse' })),
      'web',
      { base: serviceOrigin('shop.web'), n: '1' },
    );

    expect(JSON.parse(row?.value ?? '')).toEqual({
      base: { $generated: 'COMPOSER_WEB_BASE_GENERATED', redacted: false },
      n: 1,
    });
  });

  test('a service whose binding holds no secret pointer is checked once', () => {
    const seen: unknown[] = [];

    serializeInput(svc(recording(seen)), 'web', {
      greeting: 'hi',
      base: serviceOrigin('shop.web'),
    });

    expect(seen).toHaveLength(1);
  });

  test('a service whose binding holds a secret pointer is checked again with a stand-in box, which never reaches the document', () => {
    const seen: unknown[] = [];
    const key = secretVariable('KEY');

    const row = serializeInput(svc(recording(seen)), 'web', { key, token: generatedParam() });

    expect(seen).toHaveLength(2);
    const [first, second] = seen as Record<string, unknown>[];
    expect(first?.['key']).toBe(key);
    expect(isSecretPointer(first?.['token'])).toBe(true);
    expect(isSecretString(second?.['key'])).toBe(true);
    expect(isSecretString(second?.['token'])).toBe(true);
    expect(row?.value).not.toContain('composer-stand-in-not-a-secret');
    expect(JSON.parse(row?.value ?? '')).toEqual({
      key: { $platform: { name: 'KEY', secret: true } },
      token: { $generated: 'COMPOSER_WEB_TOKEN_GENERATED', redacted: true },
    });
  });

  test('an ArkType schema that deletes undeclared keys loses a secret box, and the deploy refuses it naming the field', () => {
    expect(() =>
      serializeInput(svc(type({ '+': 'delete', key: secretString() })), 'web', {
        key: secretVariable('KEY'),
      }),
    ).toThrow('input key "key" of service "web" validated to a copy of its secret');
  });

  test('a wrapped transforming field beside a secret makes ArkType copy the input, and the deploy refuses it', () => {
    expect(() =>
      serializeInput(
        svc(type({ key: secretString(), port: field(type('string.integer.parse')) })),
        'web',
        { key: secretVariable('KEY'), port: '4' },
      ),
    ).toThrow('input key "key" of service "web" validated to a copy of its secret');
  });

  test('a redacted generatedParam() copied with the input is refused the same way', () => {
    expect(() =>
      serializeInput(svc(type({ secret: secretString(), name: 'string.trim' })), 'web', {
        secret: generatedParam(),
        name: ' shop ',
      }),
    ).toThrow('input key "secret" of service "web" validated to a copy of its secret');
  });

  test("a schema that accepts a secret's pointer but refuses a box in its place is refused", () => {
    const pointerOnly: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value) =>
          isSecretPointer((value as Record<string, unknown>)['key'])
            ? { value }
            : { issues: [{ message: 'key must be a pointer' }] },
      },
    };

    expect(() => serializeInput(svc(pointerOnly), 'web', { key: secretVariable('KEY') })).toThrow(
      'invalid input for service "web": the schema accepts each secret\'s pointer but refuses a secret box in its place: key must be a pointer',
    );
  });

  test('a schema that replaces a field bound to a value known only at boot is refused', () => {
    expect(() =>
      serializeInput(svc(returning(() => ({ base: 'x' }))), 'web', {
        base: serviceOrigin('shop.web'),
      }),
    ).toThrow(
      'input key "base" of service "web" is bound to a value known only at boot, but the schema replaced it. A schema may check such a field, never move or transform it.',
    );
  });

  test('a schema that moves a pointer to another key is refused', () => {
    expect(() =>
      serializeInput(svc(returning((value) => ({ other: value['base'] }))), 'web', {
        base: serviceOrigin('shop.web'),
      }),
    ).toThrow(
      'input key "other" of service "web" validated to a value known only at boot that its binding did not put there: the schema moved it. A schema may check such a field, never move or transform it.',
    );
  });

  test("a second copy's box in place of a secret is refused, because it does not hold the secret", () => {
    const replacing = svc(returning((value) => ({ ...value, key: new SecondCopysSecretBox() })));
    expect(() => serializeInput(replacing, 'web', { key: secretVariable('STRIPE_KEY') })).toThrow(
      'input key "key" of service "web" validated to a copy of its secret',
    );
  });

  test('a schema that mints its own secret box beside a secret pointer is refused for minting, not for copying', () => {
    const minting = svc(returning((value) => ({ ...value, other: new SecretBox('minted') })));
    expect(() => serializeInput(minting, 'web', { key: secretVariable('KEY') })).toThrow(
      'input key "other" of service "web" validated to a SecretString that the binding did not supply. A schema\'s default or transform cannot create a secret, because no platform variable holds it. Provision variable.secret({ name: \'NAME\' }) in the app root and bind its value to the field.',
    );
  });
});

describe('platform variable nodes in a service binding', () => {
  const from = plainVariable('EMAIL_FROM');
  const key = secretVariable('EMAIL_KEY');
  const schema = type({ from: field(type('string')), key: secretString() });

  test('a plain node and a secret node stay in place and are written as $platform markers', () => {
    const row = serializeInput(svc(schema), 'shop.web', { from, key });

    expect(row?.value).toBe(
      '{"from":{"$platform":{"name":"EMAIL_FROM"}},"key":{"$platform":{"name":"EMAIL_KEY","secret":true}}}',
    );
    expect(row?.markers).toEqual([
      { name: 'EMAIL_FROM', path: 'from', secret: false, inArray: false },
      { name: 'EMAIL_KEY', path: 'key', secret: true, inArray: false },
    ]);
  });

  test('a plain node listed in absentVariables is left out of the document', () => {
    const optional = type({ 'from?': field(type('string')), key: secretString() });
    const row = serializeInput(
      svc(optional),
      'shop.web',
      { from, key },
      { absentVariables: new Set(['EMAIL_FROM']) },
    );

    expect(row?.value).toBe('{"key":{"$platform":{"name":"EMAIL_KEY","secret":true}}}');
    expect(row?.absent).toEqual(['from → EMAIL_FROM']);
  });

  test('an array position that reads a plain node listed in absentVariables fails, naming the variable', () => {
    expect(() =>
      resolveInputBinding({ senders: [from] }, 'shop.web', {
        absentVariables: new Set(['EMAIL_FROM']),
      }),
    ).toThrow(
      'input key "senders.0" of service "shop.web" reads the platform variable "EMAIL_FROM", which has no value. An array position cannot be left out: set the variable, or bind a literal.',
    );
  });

  test("a schema failure on a field that reads a node ends with the variable's name", () => {
    const plainField = type({ from: 'string', key: secretString() });

    expect(() => serializeInput(svc(plainField), 'shop.web', { from, key })).toThrow(
      /\nThe field "from" reads the platform variable "EMAIL_FROM"\.$/,
    );
  });

  test('a schema failure on a node in an array position names the field by the dotted path the other messages use', () => {
    expect(() =>
      serializeInput(svc(type({ list: 'number[]' })), 'shop.web', { list: ['x', from] }),
    ).toThrow(/\nThe field "list\.1" reads the platform variable "EMAIL_FROM"\.$/);
  });

  test("a schema failure on a field under a node's path also ends with its name, and a failure elsewhere does not", () => {
    const nested = type({ from: { address: 'string' }, count: 'number' });

    expect(() => serializeInput(svc(nested), 'shop.web', { from, count: 1 })).toThrow(
      /\nThe field "from" reads the platform variable "EMAIL_FROM"\.$/,
    );
    expect(() =>
      serializeInput(svc(type({ from: field(type('string')), count: 'number' })), 'shop.web', {
        from,
        count: 'x',
      }),
    ).toThrow(/which it cannot see at deploy\.$/);
  });
});
