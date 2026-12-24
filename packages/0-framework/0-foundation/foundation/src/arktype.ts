/**
 * ArkType spellings of the framework's schema leaves. Opt-in: the framework
 * accepts any Standard Schema library (ADR-0042) and nothing outside this
 * module imports arktype, so an app that uses Zod never loads it.
 */
import { type Type, type } from 'arktype';
import { blindCast } from './casts.ts';
import { describeKind } from './describe-kind.ts';
import { isPlainPointer, isSecretPointer, type Pointer } from './pointer.ts';
import { issuePath, pathText, type SchemaIssue } from './schema-issues.ts';
import { isSecretString, type SecretString } from './secret.ts';

/**
 * A schema leaf that accepts only a redacting `SecretString` box or a secret
 * pointer, so `input().<field>.expose()` type-checks and binding a plain
 * literal there fails the deploy (ADR-0042). Its error names the refused
 * value's kind, never the value.
 *
 * ```ts
 * input: type({ signingKey: secretString() })
 * ```
 */
export const secretString = (): Type<SecretString | Pointer<SecretString>> =>
  blindCast<
    Type<SecretString | Pointer<SecretString>>,
    'ArkType infers an instance of SecretField, whose instanceof check admits exactly a secret box or a secret pointer'
  >(
    type.instanceOf(SecretField).configure({
      description: 'a SecretString box — bind this field to a secret',
      actual: (value) =>
        isPlainPointer(value)
          ? 'a value known only at boot that is not a secret'
          : describeKind(value),
    }),
  );

/**
 * What `instanceof` accepts as a secret. A narrow() would do the same with one
 * ArkType, but a schema that mixes two releases of ArkType 2 can take a check of
 * one for the same kind of check of the other. An `instanceof` check can then
 * only be taken for another one, and those all refuse a string. `.or()` and
 * `.array()` add checks of other kinds, so they lose that protection.
 */
// biome-ignore lint/complexity/noStaticOnlyClass: `instanceof` needs a class
class SecretField {
  static [Symbol.hasInstance](value: unknown): boolean {
    return isSecretString(value) || isSecretPointer(value);
  }
}

/** What `field()` needs of a schema's type. ArkType 2 and 3 both have it, and comparing their whole `Type`s does not finish. */
interface ArkTypeSchema {
  readonly t: unknown;
  readonly inferIn: unknown;
  readonly description: string;
  readonly $: { readonly t: unknown };
}

interface ArkTypeIssue extends SchemaIssue {
  /** ArkType 2: the message without the path. */
  readonly problem?: string;
  /** ArkType 2: the error with its input changed. */
  transform?(change: (input: object) => object): SchemaIssue;
}

/** The members `field()` calls, with the same meaning in ArkType 2 and 3. */
interface ArkTypeMethods {
  readonly description: string;
  readonly '~standard': {
    validate(value: unknown): { readonly issues?: readonly ArkTypeIssue[] };
  };
  or(definition: readonly ['object', ':', (value: unknown) => boolean]): ArkTypeMethods;
  configure(config: Record<string, (error: FieldError) => string>): ArkTypeMethods;
}

/** Where a wrapped field's error sits, and what it was given. */
interface FieldError {
  readonly data: unknown;
  readonly path: readonly PropertyKey[];
  readonly code: string;
}

/**
 * The error `inner` reports for the wrapped field's value: what a wrapped field
 * reports for a value that is not a pointer. The field reports one error at its
 * own path, so an error inside an object carries its full path in its text.
 */
function innerMessage(inner: ArkTypeMethods, field: FieldError): string {
  const { issues } = inner['~standard'].validate(field.data);
  if (issues === undefined) {
    return `must be ${inner.description} (was ${describeKind(field.data)})`;
  }
  return Array.from(issues, (issue) => {
    const path = [...field.path, ...issuePath(issue)];
    if (issue.problem === undefined) {
      return path.length === field.path.length
        ? issue.message
        : `${pathText(path)}: ${issue.message}`;
    }
    // ArkType 2 writes the field's name before `problem`, except in a union's error.
    if (field.code !== 'union' || issue.transform === undefined) return issue.problem;
    return issue.transform((input) => ({
      ...input,
      relativePath: undefined,
      prefixPath: undefined,
      path,
    })).message;
  }).join('; ');
}

/**
 * Wraps the schema of one field so the field also accepts a plain pointer,
 * which stands for a value known only at boot. The field's input type is
 * `In | Pointer<In>` and its output type `Out | Pointer<In>`, where `In` and
 * `Out` are `inner`'s. A value that is not a pointer gets `inner`'s error.
 * The field holds the whole value its source supplies, which may be an object
 * or an array.
 * Put a default outside the wrapper.
 *
 * ```ts
 * input: type({ from: field(type('string')), port: field(type('string.integer.parse')) })
 * ```
 */
export function field<S extends ArkTypeSchema>(
  inner: S,
): Type<S['t'] | Pointer<S['inferIn']>, S['$']['t']> {
  // Built from `inner` alone: the app's ArkType can be another major than the one imported here.
  const schema = blindCast<
    ArkTypeMethods,
    'every ArkType type has these members; ArkTypeSchema leaves them out because their types differ between ArkType 2 and 3'
  >(inner);
  const message = (error: FieldError) => innerMessage(schema, error);
  return blindCast<
    Type<S['t'] | Pointer<S['inferIn']>, S['$']['t']>,
    "ArkTypeMethods carries no type parameters; the union accepts what the inner schema accepts, or a plain pointer, which stands for a value of the inner schema's input type"
  >(
    schema
      .or(['object', ':', (value) => isPlainPointer(value)])
      .configure(isArkType3(schema) ? { message } : { problem: message }),
  );
}

/** ArkType 3 replaced the `problem` setting with `message`, and gave its types a method of that name. */
function isArkType3(schema: ArkTypeMethods): boolean {
  return 'message' in schema;
}
