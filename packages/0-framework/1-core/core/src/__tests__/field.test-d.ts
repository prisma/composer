import { field as arkField, secretString as arkSecretString } from '@internal/foundation/arktype';
import { POINTER } from '@internal/foundation/pointer';
import { field as zodField, secretString as zodSecretString } from '@internal/foundation/zod';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { type } from 'arktype';
import { expectTypeOf, test } from 'vitest';
import { z } from 'zod';
import { string } from '../config.ts';
import type {
  Deps,
  Expose,
  InputBindingOf,
  InputValueOf,
  ModuleInputField,
  ModuleNode,
  PlainData,
  PlainPointer,
  Pointer,
  RuntimeValue,
  SecretBox,
  SecretString,
  ServiceNode,
  Value,
} from '../exports/index.ts';
import {
  dependency,
  isPlainPointer,
  isSecretPointer,
  isSecretString,
  module,
  resolve,
  resource,
  service,
} from '../exports/index.ts';
import type { LoadOverrides } from '../exports/testing.ts';
import { conn, providerContract } from './helpers.ts';

declare const plainRuntime: RuntimeValue<string>;
declare const secretRuntime: RuntimeValue<SecretString>;
declare const text: Value<string>;
declare const secretValue: Value<SecretString>;
declare const plainData: Value<PlainData>;

const arkSchema = type({
  from: arkField(type('string')),
  port: arkField(type('string.integer.parse')),
  host: 'string',
  key: arkSecretString(),
});
const zodSchema = z.object({
  from: zodField(z.string()),
  port: zodField(z.string().transform(Number)),
  host: z.string(),
  key: zodSecretString(),
});

const arkChild = module('ark-child', { input: arkSchema }, () => {});
const zodChild = module('zod-child', { input: zodSchema }, () => {});

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};

type In<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>;
type Out<S extends StandardSchemaV1> = StandardSchemaV1.InferOutput<S>;

test("ArkType: a wrapped field's input is In | Pointer<In> and its output Out | Pointer<In>", () => {
  expectTypeOf<In<typeof arkSchema>['from']>().toEqualTypeOf<string | Pointer<string>>();
  expectTypeOf<In<typeof arkSchema>['port']>().toEqualTypeOf<string | Pointer<string>>();
  expectTypeOf<In<typeof arkSchema>['host']>().toEqualTypeOf<string>();
  expectTypeOf<Out<typeof arkSchema>['from']>().toEqualTypeOf<string | Pointer<string>>();
  expectTypeOf<Out<typeof arkSchema>['port']>().toEqualTypeOf<number | Pointer<string>>();
  expectTypeOf<Out<typeof arkSchema>['host']>().toEqualTypeOf<string>();
});

test("Zod: a wrapped field's input is In | Pointer<In> and its output Out | Pointer<In>", () => {
  expectTypeOf<In<typeof zodSchema>['from']>().toEqualTypeOf<string | Pointer<string>>();
  expectTypeOf<In<typeof zodSchema>['port']>().toEqualTypeOf<string | Pointer<string>>();
  expectTypeOf<In<typeof zodSchema>['host']>().toEqualTypeOf<string>();
  expectTypeOf<Out<typeof zodSchema>['from']>().toEqualTypeOf<string | Pointer<string>>();
  expectTypeOf<Out<typeof zodSchema>['port']>().toEqualTypeOf<number | Pointer<string>>();
  expectTypeOf<Out<typeof zodSchema>['host']>().toEqualTypeOf<string>();
});

test('a plain field takes no pointer', () => {
  // @ts-expect-error a plain field takes no pointer
  const ark: In<typeof arkSchema>['host'] = {} as Pointer<string>;
  // @ts-expect-error a plain field takes no pointer
  const zod: In<typeof zodSchema>['host'] = {} as Pointer<string>;
  void [ark, zod];
});

test('a wrapped field of another type takes no pointer to text', () => {
  const arkNumber = arkField(type('number'));
  const zodNumber = zodField(z.number());
  // @ts-expect-error a wrapped number field takes a Pointer<number>, not a Pointer<string>
  const ark: In<typeof arkNumber> = {} as Pointer<string>;
  // @ts-expect-error a wrapped number field takes a Pointer<number>, not a Pointer<string>
  const zod: In<typeof zodNumber> = {} as Pointer<string>;
  void [ark, zod];
});

test('a wrapped text field takes no secret pointer', () => {
  // @ts-expect-error a wrapped text field takes no secret pointer
  const ark: In<typeof arkSchema>['from'] = {} as Pointer<SecretString>;
  // @ts-expect-error a wrapped text field takes no secret pointer
  const zod: In<typeof zodSchema>['from'] = {} as Pointer<SecretString>;
  void [ark, zod];
});

test('secretString() reads as a SecretString or a secret pointer in both libraries', () => {
  const ark = arkSecretString();
  const zod = zodSecretString();
  expectTypeOf<In<typeof ark>>().toEqualTypeOf<SecretString | Pointer<SecretString>>();
  expectTypeOf<Out<typeof ark>>().toEqualTypeOf<SecretString | Pointer<SecretString>>();
  expectTypeOf<In<typeof zod>>().toEqualTypeOf<SecretString | Pointer<SecretString>>();
  expectTypeOf<Out<typeof zod>>().toEqualTypeOf<SecretString | Pointer<SecretString>>();
});

test('ArkType: a default outside the wrapper keeps the wrapped output', () => {
  const schema = type({ from: arkField(type('string')).default('d') });
  expectTypeOf<Out<typeof schema>['from']>().toEqualTypeOf<string | Pointer<string>>();
});

test('in a module body a wrapped field is a value of Out | Pointer<In>', () => {
  module('m', { input: arkSchema }, ({ input }) => {
    expectTypeOf(input.from).toEqualTypeOf<ModuleInputField<string | Pointer<string>>>();
    expectTypeOf(input.port).toEqualTypeOf<ModuleInputField<number | Pointer<string>>>();
    expectTypeOf(input.host).toEqualTypeOf<ModuleInputField<string>>();
  });
  module('m', { input: zodSchema }, ({ input }) => {
    expectTypeOf(input.from).toEqualTypeOf<ModuleInputField<string | Pointer<string>>>();
    expectTypeOf(input.port).toEqualTypeOf<ModuleInputField<number | Pointer<string>>>();
    expectTypeOf(input.host).toEqualTypeOf<ModuleInputField<string>>();
  });
});

test('in a module body a wrapped object field is one field, with no nested fields', () => {
  const smtp = { user: 'string', port: 'number' } as const;
  module('m', { input: type({ smtp: arkField(type(smtp)), plain: smtp }) }, ({ input }) => {
    expectTypeOf(input.smtp).toEqualTypeOf<
      ModuleInputField<{ user: string; port: number } | Pointer<{ user: string; port: number }>>
    >();
    expectTypeOf(input.plain.user).toEqualTypeOf<ModuleInputField<string>>();
    // @ts-expect-error a wrapped object field may be a pointer at deploy, so it has no nested fields
    void input.smtp.user;
  });
  const zodSmtp = z.object({ user: z.string() });
  module('m', { input: z.object({ smtp: zodField(zodSmtp) }) }, ({ input }) => {
    // @ts-expect-error a wrapped object field may be a pointer at deploy, so it has no nested fields
    void input.smtp.user;
  });
});

test("a wrapped field's binding takes a literal, a deploy-time value and a plain runtime value", () => {
  module('shop', ({ provision }) => {
    provision(arkChild, { id: 'a', input: { from: 'x', port: '1', host: 'h', key: secretValue } });
    provision(arkChild, {
      id: 'b',
      input: { from: text, port: text, host: 'h', key: secretValue },
    });
    provision(arkChild, {
      id: 'c',
      input: { from: plainRuntime, port: plainRuntime, host: 'h', key: secretValue },
    });
    provision(zodChild, { id: 'd', input: { from: 'x', port: '1', host: 'h', key: secretValue } });
    provision(zodChild, {
      id: 'e',
      input: { from: text, port: text, host: 'h', key: secretValue },
    });
    provision(zodChild, {
      id: 'f',
      input: { from: plainRuntime, port: plainRuntime, host: 'h', key: secretValue },
    });
  });
});

test("a wrapped field's binding refuses a secret runtime value", () => {
  module('shop', ({ provision }) => {
    provision(arkChild, {
      id: 'a',
      // @ts-expect-error a wrapped text field takes no secret runtime value
      input: { from: secretRuntime, port: '1', host: 'h', key: secretValue },
    });
    provision(zodChild, {
      id: 'b',
      // @ts-expect-error a wrapped text field takes no secret runtime value
      input: { from: secretRuntime, port: '1', host: 'h', key: secretValue },
    });
  });
});

test("a plain field's binding refuses a runtime value", () => {
  module('shop', ({ provision }) => {
    provision(arkChild, {
      id: 'a',
      // @ts-expect-error a plain field takes no runtime value
      input: { from: 'x', port: '1', host: plainRuntime, key: secretValue },
    });
    provision(zodChild, {
      id: 'b',
      // @ts-expect-error a plain field takes no runtime value
      input: { from: 'x', port: '1', host: plainRuntime, key: secretValue },
    });
  });
});

test("a secretString() field's binding refuses a plain runtime value", () => {
  module('shop', ({ provision }) => {
    provision(arkChild, {
      // @ts-expect-error a secret field takes no plain runtime value
      input: { from: 'x', port: '1', host: 'h', key: plainRuntime },
    });
  });
});

test("a wrapped module field passes on into a service's input binding", () => {
  const sink = service({
    name: 'sink',
    extension: 'test/pack',
    type: 'fake/compute',
    inputs: {},
    params: {},
    input: type({ from: arkField(type('string')) }),
    build,
  });
  module('m', { input: type({ from: arkField(type('string')) }) }, ({ input, provision }) => {
    provision(sink, { input: { from: input.from } });
  });
});

test('RuntimeValue<T> is Value<Pointer<T>>', () => {
  expectTypeOf<RuntimeValue<string>>().toEqualTypeOf<Value<Pointer<string>>>();
});

test('isPlainPointer() narrows to PlainPointer, isSecretPointer() to Pointer<SecretString>', () => {
  const x: unknown = undefined;
  if (isPlainPointer(x)) expectTypeOf(x).toEqualTypeOf<PlainPointer>();
  if (isSecretPointer(x)) expectTypeOf(x).toEqualTypeOf<Pointer<SecretString>>();
});

test('a plain pointer of any data type is a PlainPointer, and a secret pointer is not', () => {
  expectTypeOf<Pointer<string>>().toExtend<PlainPointer>();
  expectTypeOf<Pointer<number>>().toExtend<PlainPointer>();
  expectTypeOf<Pointer<{ readonly port: number }>>().toExtend<PlainPointer>();
  expectTypeOf<Pointer<SecretString>>().not.toExtend<PlainPointer>();
});

test('the two kinds of pointer do not fit each other', () => {
  // @ts-expect-error a secret pointer is not a plain pointer
  const a: Pointer<string> = {} as Pointer<SecretString>;
  // @ts-expect-error a plain pointer is not a secret pointer
  const b: Pointer<SecretString> = {} as Pointer<string>;
  void [a, b];
});

test("a pointer's kind follows its type", () => {
  expectTypeOf<Pointer<string>[typeof POINTER]>().toEqualTypeOf<'plain'>();
  expectTypeOf<Pointer<number>[typeof POINTER]>().toEqualTypeOf<'plain'>();
  expectTypeOf<Pointer<SecretString>[typeof POINTER]>().toEqualTypeOf<'secret'>();
  expectTypeOf<Pointer<unknown>[typeof POINTER]>().toEqualTypeOf<'secret' | 'plain'>();
  // @ts-expect-error a Pointer<string> cannot say its variable holds a secret
  const plain: Pointer<string> = { [POINTER]: 'secret' };
  // @ts-expect-error a Pointer<SecretString> cannot say its variable holds plain text
  const secret: Pointer<SecretString> = { [POINTER]: 'plain' };
  const either: Pointer<unknown> = {} as Pointer<SecretString>;
  void [plain, secret, either];
});

const arkNested = type({
  smtp: { user: arkField(type('string')), password: arkSecretString() },
  'replyTo?': arkField(type('string')),
  tags: arkField(type('string')).array(),
});
const zodNested = z.object({
  smtp: z.object({ user: zodField(z.string()), password: zodSecretString() }),
  replyTo: zodField(z.string()).optional(),
  tags: z.array(zodField(z.string())),
});

test("ArkType: service.input() is the schema's output with every pointer removed", () => {
  expectTypeOf<InputValueOf<typeof arkSchema>>().toEqualTypeOf<{
    from: string;
    port: number;
    host: string;
    key: SecretString;
  }>();
  expectTypeOf<InputValueOf<typeof arkNested>>().toEqualTypeOf<{
    smtp: { user: string; password: SecretString };
    replyTo?: string;
    tags: string[];
  }>();
});

test("Zod: service.input() is the schema's output with every pointer removed", () => {
  expectTypeOf<InputValueOf<typeof zodSchema>>().toEqualTypeOf<{
    from: string;
    port: number;
    host: string;
    key: SecretString;
  }>();
  expectTypeOf<InputValueOf<typeof zodNested>>().toEqualTypeOf<{
    smtp: { user: string; password: SecretString };
    replyTo?: string | undefined;
    tags: string[];
  }>();
});

test('service.input() keeps the type of the value a secret box holds', () => {
  const schema = type({
    token: type('unknown').narrow((value): value is SecretBox<'token'> => isSecretString(value)),
    port: 'string.integer.parse',
  });
  expectTypeOf<InputValueOf<typeof schema>['token']>().toEqualTypeOf<SecretBox<'token'>>();
});

test('a schema without type information still reads as unknown', () => {
  expectTypeOf<InputValueOf<StandardSchemaV1>>().toEqualTypeOf<unknown>();
});

test("mockService()'s input double takes the shape service.input() returns, with no pointer", () => {
  expectTypeOf<LoadOverrides<Record<never, never>, typeof arkSchema>['input']>().toEqualTypeOf<
    InputValueOf<typeof arkSchema>
  >();
  // @ts-expect-error a test double holds the text the service reads, never a pointer
  const double: LoadOverrides<Record<never, never>, typeof arkSchema>['input']['from'] =
    {} as Pointer<string>;
  void double;
});

test('a secretString() field of a module takes a secret runtime value, and the body sees it as a value of SecretString | Pointer<SecretString>', () => {
  module('shop', ({ provision }) => {
    provision(arkChild, {
      id: 'a',
      input: { from: 'x', port: '1', host: 'h', key: secretRuntime },
    });
    provision(zodChild, {
      id: 'b',
      input: { from: 'x', port: '1', host: 'h', key: secretRuntime },
    });
  });
  module('m', { input: arkSchema }, ({ input }) => {
    expectTypeOf(input.key).toEqualTypeOf<ModuleInputField<SecretString | Pointer<SecretString>>>();
  });
});

const arkDated = type({ when: 'string.date.parse', from: arkField(type('string')) });
const zodDated = z.object({
  when: z.coerce.date(),
  seen: z.map(z.string(), z.number()),
  from: zodField(z.string()),
});
declare const arkDatedInput: InputValueOf<typeof arkDated>;
declare const zodDatedInput: InputValueOf<typeof zodDated>;

test('service.input() keeps a class instance in the output, such as a Date or a Map', () => {
  expectTypeOf<InputValueOf<typeof arkDated>>().toEqualTypeOf<{ when: Date; from: string }>();
  expectTypeOf<InputValueOf<typeof zodDated>>().toEqualTypeOf<{
    when: Date;
    seen: Map<string, number>;
    from: string;
  }>();
  expectTypeOf(arkDatedInput.when.getTime()).toEqualTypeOf<number>();
  expectTypeOf(zodDatedInput.when.getTime()).toEqualTypeOf<number>();
});

const NOT_DEPLOY_TIME =
  'a resolve() dependency must be a deploy-time value, never a value known only at boot or a field wrapped with field(); to compute with an input field, declare it plain' as const;

/** The type `resolve()` requires of the dependency tuple `D`. */
type Dependencies<D extends readonly Value<unknown>[]> = Parameters<typeof resolve<D, string>>[0];

test('resolve() lists deploy-time values: a plain field, a computed value, and a field typed unknown or any', () => {
  const untyped = z.object({ meta: z.unknown(), loose: z.any() });
  module('m', { input: arkSchema }, ({ input, environment }) => {
    resolve([input.host, environment.name, text], (values) => {
      expectTypeOf(values).toEqualTypeOf<readonly [string, string, string]>();
      return values[0];
    });
  });
  module('m', { input: untyped }, ({ input }) => {
    resolve([input.meta, input.loose], ([meta, loose]) => {
      expectTypeOf(meta).toEqualTypeOf<unknown>();
      expectTypeOf(loose).toBeAny();
      return 'x';
    });
  });
});

test('resolve() lists a dependency whose type is recursive, such as PlainData or a JSON field', () => {
  resolve([plainData], ([data]) => {
    expectTypeOf(data).toEqualTypeOf<PlainData>();
    return 'x';
  });
  module('m', { input: z.object({ meta: z.json() }) }, ({ input }) => {
    resolve([input.meta], () => 'x');
  });
});

test('listing a runtime value or a wrapped field in resolve() fails to compile', () => {
  // @ts-expect-error a plain runtime value is not a deploy-time value
  resolve([plainRuntime], () => 'x');
  // @ts-expect-error a secret runtime value is not a deploy-time value
  resolve([secretRuntime], () => 'x');
  module('m', { input: arkSchema }, ({ input }) => {
    // @ts-expect-error a wrapped field may hold a pointer
    resolve([input.from], () => 'x');
    // @ts-expect-error a wrapped transforming field may hold a pointer
    resolve([input.port], () => 'x');
    // @ts-expect-error a secretString() field may hold a secret pointer
    resolve([input.key], () => 'x');
  });
  module('m', { input: zodSchema }, ({ input }) => {
    // @ts-expect-error a wrapped field may hold a pointer
    resolve([input.from], () => 'x');
    // @ts-expect-error a secretString() field may hold a secret pointer
    resolve([input.key], () => 'x');
  });
  module('m', { input: arkNested }, ({ input }) => {
    // @ts-expect-error an object field whose leaves are wrapped may hold a pointer
    resolve([input.smtp], () => 'x');
    // @ts-expect-error an array of wrapped fields may hold a pointer
    resolve([input.tags], () => 'x');
  });
});

test('the type error says a dependency must be a deploy-time value', () => {
  expectTypeOf<Dependencies<readonly [Value<string>, RuntimeValue<string>]>>().toEqualTypeOf<
    readonly [Value<string>, typeof NOT_DEPLOY_TIME]
  >();
  expectTypeOf<
    Dependencies<readonly [Value<{ smtp: { user: string | Pointer<string> } }>]>
  >().toEqualTypeOf<readonly [typeof NOT_DEPLOY_TIME]>();
});

test('a field read from the input binds, nested or optional, and the whole input does not, in both libraries', () => {
  const arkNestedChild = module('ark-nested', { input: arkNested }, () => {});
  const zodNestedChild = module('zod-nested', { input: zodNested }, () => {});
  module('m', { input: arkNested }, ({ input, provision }) => {
    expectTypeOf(input.smtp.user).toEqualTypeOf<ModuleInputField<string | Pointer<string>>>();
    expectTypeOf(input.replyTo).toEqualTypeOf<
      ModuleInputField<string | Pointer<string> | undefined>
    >();
    provision(arkNestedChild, {
      input: { smtp: input.smtp, replyTo: input.replyTo, tags: input.tags },
    });
    provision(arkNestedChild, {
      id: 'two',
      input: { smtp: { user: input.smtp.user, password: input.smtp.password }, tags: input.tags },
    });
    // @ts-expect-error the whole input is not a value
    provision(arkNestedChild, { id: 'three', input });
  });
  module('m', { input: zodNested }, ({ input, provision }) => {
    expectTypeOf(input.smtp.user).toEqualTypeOf<ModuleInputField<string | Pointer<string>>>();
    expectTypeOf(input.replyTo).toEqualTypeOf<
      ModuleInputField<string | Pointer<string> | undefined>
    >();
    provision(zodNestedChild, {
      input: { smtp: input.smtp, replyTo: input.replyTo, tags: input.tags },
    });
    provision(zodNestedChild, {
      id: 'two',
      input: { smtp: { user: input.smtp.user, password: input.smtp.password }, tags: input.tags },
    });
    // @ts-expect-error the whole input is not a value
    provision(zodNestedChild, { id: 'three', input });
  });
});

const arkService = service({
  name: 'ark-service',
  extension: 'test/pack',
  type: 'fake/compute',
  inputs: {},
  params: {},
  input: arkSchema,
  build,
});
const zodService = service({
  name: 'zod-service',
  extension: 'test/pack',
  type: 'fake/compute',
  inputs: {},
  params: {},
  input: zodSchema,
  build,
});
const arkNestedService = service({
  name: 'ark-nested-service',
  extension: 'test/pack',
  type: 'fake/compute',
  inputs: {},
  params: {},
  input: arkNested,
  build,
});
const zodNestedService = service({
  name: 'zod-nested-service',
  extension: 'test/pack',
  type: 'fake/compute',
  inputs: {},
  params: {},
  input: zodNested,
  build,
});

test("a service's binding takes a literal, a deploy-time value and a plain runtime value in a wrapped field, and a secret runtime value in a secretString() field", () => {
  module('shop', ({ provision }) => {
    provision(arkService, {
      id: 'a',
      input: { from: 'x', port: '1', host: 'h', key: secretRuntime },
    });
    provision(arkService, {
      id: 'b',
      input: { from: text, port: text, host: text, key: secretValue },
    });
    provision(arkService, {
      id: 'c',
      input: { from: plainRuntime, port: plainRuntime, host: 'h', key: secretRuntime },
    });
    provision(zodService, {
      id: 'd',
      input: { from: 'x', port: '1', host: 'h', key: secretRuntime },
    });
    provision(zodService, {
      id: 'e',
      input: { from: text, port: text, host: text, key: secretValue },
    });
    provision(zodService, {
      id: 'f',
      input: { from: plainRuntime, port: plainRuntime, host: 'h', key: secretRuntime },
    });
  });
});

test("a service's binding refuses a wrong literal", () => {
  module('shop', ({ provision }) => {
    provision(arkService, {
      id: 'a',
      // @ts-expect-error a text field takes no number
      input: { from: 'x', port: '1', host: 4, key: secretRuntime },
    });
    provision(zodService, {
      id: 'b',
      // @ts-expect-error a text field takes no number
      input: { from: 4, port: '1', host: 'h', key: secretRuntime },
    });
    // @ts-expect-error a required field must be bound
    provision(arkService, { id: 'c', input: { from: 'x', port: '1', key: secretRuntime } });
  });
});

test("a service's binding refuses a secret runtime value in a plain or a wrapped text field", () => {
  module('shop', ({ provision }) => {
    provision(arkService, {
      id: 'a',
      // @ts-expect-error a plain field takes no runtime value
      input: { from: 'x', port: '1', host: secretRuntime, key: secretRuntime },
    });
    provision(arkService, {
      id: 'b',
      // @ts-expect-error a wrapped text field takes no secret runtime value
      input: { from: secretRuntime, port: '1', host: 'h', key: secretRuntime },
    });
    provision(zodService, {
      id: 'c',
      // @ts-expect-error a plain field takes no runtime value
      input: { from: 'x', port: '1', host: secretRuntime, key: secretRuntime },
    });
    provision(zodService, {
      id: 'd',
      // @ts-expect-error a wrapped text field takes no secret runtime value
      input: { from: secretRuntime, port: '1', host: 'h', key: secretRuntime },
    });
  });
});

test("a service's binding refuses a plain runtime value in a plain or a secretString() field", () => {
  module('shop', ({ provision }) => {
    provision(arkService, {
      id: 'a',
      // @ts-expect-error a plain field takes no runtime value
      input: { from: 'x', port: '1', host: plainRuntime, key: secretRuntime },
    });
    provision(arkService, {
      id: 'b',
      // @ts-expect-error a secret field takes no plain runtime value
      input: { from: 'x', port: '1', host: 'h', key: plainRuntime },
    });
    provision(zodService, {
      id: 'c',
      // @ts-expect-error a plain field takes no runtime value
      input: { from: 'x', port: '1', host: plainRuntime, key: secretRuntime },
    });
    provision(zodService, {
      id: 'd',
      // @ts-expect-error a secret field takes no plain runtime value
      input: { from: 'x', port: '1', host: 'h', key: plainRuntime },
    });
  });
});

declare const pointer: Pointer<string>;
declare const secretPointer: Pointer<SecretString>;
declare const box: SecretString;

test('no binding takes a SecretBox or a pointer written as a literal', () => {
  module('shop', ({ provision }) => {
    // @ts-expect-error a secret's value never sits in the code
    provision(arkService, { id: 'a', input: { from: 'x', port: '1', host: 'h', key: box } });
    provision(arkService, {
      id: 'b',
      // @ts-expect-error a pointer is never a literal
      input: { from: pointer, port: '1', host: 'h', key: secretRuntime },
    });
    provision(arkService, {
      id: 'c',
      // @ts-expect-error a pointer is never a literal
      input: { from: 'x', port: '1', host: 'h', key: secretPointer },
    });
    // @ts-expect-error a secret's value never sits in the code
    provision(arkChild, { id: 'd', input: { from: 'x', port: '1', host: 'h', key: box } });
    provision(arkChild, {
      id: 'e',
      // @ts-expect-error a pointer is never a literal
      input: { from: pointer, port: '1', host: 'h', key: secretRuntime },
    });
    provision(arkChild, {
      id: 'f',
      // @ts-expect-error a pointer is never a literal
      input: { from: 'x', port: '1', host: 'h', key: secretPointer },
    });
    provision(arkNestedService, {
      id: 'g',
      // @ts-expect-error a pointer is never a literal, in an array either
      input: { smtp: { user: 'u', password: secretRuntime }, tags: [pointer] },
    });
  });
});

test("a module passes its fields on into a service's binding, nested, optional or whole, in both libraries", () => {
  module('m', { input: arkNested }, ({ input, provision }) => {
    provision(arkNestedService, {
      input: { smtp: input.smtp, replyTo: input.replyTo, tags: input.tags },
    });
    provision(arkNestedService, {
      id: 'two',
      input: { smtp: { user: input.smtp.user, password: input.smtp.password }, tags: input.tags },
    });
    // @ts-expect-error the whole input is not a value
    provision(arkNestedService, { id: 'three', input });
  });
  module('m', { input: zodNested }, ({ input, provision }) => {
    provision(zodNestedService, {
      input: { smtp: input.smtp, replyTo: input.replyTo, tags: input.tags },
    });
    provision(zodNestedService, {
      id: 'two',
      input: { smtp: { user: input.smtp.user, password: input.smtp.password }, tags: input.tags },
    });
    // @ts-expect-error the whole input is not a value
    provision(zodNestedService, { id: 'three', input });
  });
});

const arkSmtp = type({ user: arkField(type('string')), password: arkSecretString() });
const smtpService = service({
  name: 'smtp',
  extension: 'test/pack',
  type: 'fake/compute',
  inputs: {},
  params: {},
  input: arkSmtp,
  build,
});

test("a module's object field may be a service's whole binding", () => {
  module('m', { input: arkNested }, ({ input, provision }) => {
    provision(smtpService, { input: input.smtp });
    // @ts-expect-error a wrapped field is not an object
    provision(smtpService, { id: 'two', input: input.replyTo });
  });
});

test('a service whose schema carries no type information takes any binding, the whole input included; Load refuses that', () => {
  const untyped = service({
    name: 'untyped',
    extension: 'test/pack',
    type: 'fake/compute',
    inputs: {},
    params: {},
    input: {} as StandardSchemaV1,
    build,
  });
  module('m', { input: arkNested }, ({ input, provision }) => {
    provision(untyped, { input: { anything: 4, key: secretRuntime } });
    provision(untyped, { id: 'two', input });
  });
});

const pgContract = providerContract('fake/postgres', { url: '' });
const pgNode = resource({ name: 'db', extension: 'test/pack', provides: pgContract });
const pgDep = dependency({
  name: 'db',
  type: 'fake/postgres',
  connection: conn({ url: string() }, (v) => ({ url: v.url })),
  required: pgContract,
});
const arkServiceWithDeps = service({
  name: 'ark-service-with-deps',
  extension: 'test/pack',
  type: 'fake/compute',
  inputs: { db: pgDep },
  params: {},
  input: arkSchema,
  build,
});
const arkChildWithDeps = module(
  'ark-child-with-deps',
  { deps: { db: pgDep }, input: arkSchema },
  () => {},
);

test('a service and a module with dependencies take a binding typed from their schema', () => {
  module('shop', ({ provision }) => {
    const db = provision(pgNode);
    provision(arkServiceWithDeps, {
      deps: { db },
      input: { from: plainRuntime, port: '1', host: 'h', key: secretRuntime },
    });
    provision(arkChildWithDeps, {
      deps: { db },
      input: { from: plainRuntime, port: '1', host: 'h', key: secretRuntime },
    });
  });
});

test('a service and a module with dependencies refuse a wrong literal, the wrong kind of runtime value, and a missing input', () => {
  module('shop', ({ provision }) => {
    const db = provision(pgNode);
    provision(arkServiceWithDeps, {
      id: 'a',
      deps: { db },
      // @ts-expect-error a text field takes no number
      input: { from: 'x', port: '1', host: 4, key: secretRuntime },
    });
    provision(arkServiceWithDeps, {
      id: 'b',
      deps: { db },
      // @ts-expect-error a secret field takes no plain runtime value
      input: { from: 'x', port: '1', host: 'h', key: plainRuntime },
    });
    // @ts-expect-error a node that declares an input schema must be bound
    provision(arkServiceWithDeps, { id: 'c', deps: { db } });
    provision(arkChildWithDeps, {
      id: 'd',
      deps: { db },
      // @ts-expect-error a text field takes no number
      input: { from: 'x', port: '1', host: 4, key: secretRuntime },
    });
    provision(arkChildWithDeps, {
      id: 'e',
      deps: { db },
      // @ts-expect-error a wrapped text field takes no secret runtime value
      input: { from: secretRuntime, port: '1', host: 'h', key: secretRuntime },
    });
    // @ts-expect-error a node that declares an input schema must be bound
    provision(arkChildWithDeps, { id: 'f', deps: { db } });
  });
});

test('a service and a module with dependencies refuse the whole input of a module', () => {
  module('m', { input: arkSchema }, ({ input, provision }) => {
    const db = provision(pgNode);
    // @ts-expect-error the whole input is not a value
    provision(arkServiceWithDeps, { deps: { db }, input });
    // @ts-expect-error the whole input is not a value
    provision(arkChildWithDeps, { deps: { db }, input });
  });
});

test('a generic wrapper provisions a service or a module that declares no dependencies and no input', () => {
  type None = Record<never, never>;
  function wrapService<E extends Expose>(s: ServiceNode<None, None, E, undefined>) {
    return module('w', ({ provision }) => {
      provision(s);
    });
  }
  function wrapModule<E extends Expose>(m: ModuleNode<None, E, undefined>) {
    return module('w', ({ provision }) => {
      provision(m);
    });
  }
  expectTypeOf(wrapService).toBeFunction();
  expectTypeOf(wrapModule).toBeFunction();
});

test('a generic wrapper with dependencies passes on a binding typed InputBindingOf<I>, or none for a node without an input schema', () => {
  type None = Record<never, never>;
  function wrapService<D extends Deps, I extends StandardSchemaV1 | undefined>(
    s: ServiceNode<D, None, None, I>,
    input: InputBindingOf<I>,
  ) {
    return module('w', { deps: s.inputs }, ({ deps, provision }) => {
      provision(s, { deps, input });
    });
  }
  function wrapModule<D extends Deps, I extends StandardSchemaV1 | undefined>(
    m: ModuleNode<D, None, I>,
    input: InputBindingOf<I>,
  ) {
    return module('w', { deps: m.deps }, ({ deps, provision }) => {
      provision(m, { deps, input });
    });
  }
  function wrapUnbound<D extends Deps>(s: ServiceNode<D, None, None, undefined>) {
    return module('w', { deps: s.inputs }, ({ deps, provision }) => {
      provision(s, { deps });
    });
  }
  expectTypeOf(wrapService).toBeFunction();
  expectTypeOf(wrapModule).toBeFunction();
  expectTypeOf(wrapUnbound).toBeFunction();
});

test('a generic wrapper passes on a node widened to the default schema type, with input: opts.input', () => {
  type None = Record<never, never>;
  function wrapService<I extends StandardSchemaV1>(
    s: ServiceNode<None, None, None, I>,
    input: InputBindingOf<I>,
  ) {
    return module('w', ({ provision }) => {
      const widened: ServiceNode<None, None, None> = s;
      provision(widened, { input });
    });
  }
  function wrapModule<I extends StandardSchemaV1>(
    m: ModuleNode<None, None, I>,
    input: InputBindingOf<I>,
  ) {
    return module('w', ({ provision }) => {
      const widened: ModuleNode<None, None> = m;
      provision(widened, { input });
    });
  }
  expectTypeOf(wrapService).toBeFunction();
  expectTypeOf(wrapModule).toBeFunction();
});
