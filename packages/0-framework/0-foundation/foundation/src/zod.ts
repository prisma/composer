/**
 * Zod spellings of the framework's schema leaves. Opt-in: the framework
 * accepts any Standard Schema library (ADR-0042) and nothing outside this
 * module imports zod, so an app that uses ArkType never loads it.
 */
import { z } from 'zod';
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
 * input: z.object({ signingKey: secretString() })
 * ```
 */
export const secretString = () =>
  z.custom<SecretString | Pointer<SecretString>>(
    (value) => isSecretString(value) || isSecretPointer(value),
    {
      error: (issue) =>
        `must be a SecretString box — bind this field to a secret (was ${
          isPlainPointer(issue.input)
            ? 'a value known only at boot that is not a secret'
            : describeKind(issue.input)
        })`,
    },
  );

/**
 * The text of the issues that the wrapped schema reports. The field reports one
 * issue at its own path, so an issue inside an object carries its full path.
 */
function innerMessage(field: readonly PropertyKey[], issues: readonly SchemaIssue[]): string {
  return issues
    .map((issue) => {
      const path = issuePath(issue);
      return path.length === 0
        ? issue.message
        : `${pathText([...field, ...path])}: ${issue.message}`;
    })
    .join('; ');
}

/**
 * Wraps the schema of one field so the field also accepts a plain pointer,
 * which stands for a value known only at boot. The field's input type is
 * `In | Pointer<In>` and its output type `Out | Pointer<In>`, where `In` and
 * `Out` are `inner`'s. A value that is not a pointer gets `inner`'s error.
 * The field holds the whole value its source supplies, which may be an object
 * or an array.
 *
 * ```ts
 * input: z.object({ from: field(z.string()), port: field(z.string().transform(Number)) })
 * ```
 */
export function field<S extends z.ZodType>(
  inner: S,
): z.ZodType<z.output<S> | Pointer<z.input<S>>, z.input<S> | Pointer<z.input<S>>> {
  const pointer = z.custom((value) => isPlainPointer(value));
  return blindCast<
    z.ZodType<z.output<S> | Pointer<z.input<S>>, z.input<S> | Pointer<z.input<S>>>,
    "Zod infers the pointer branch as unknown; the branch admits only a plain pointer, which stands for a value of the inner schema's input type"
  >(
    z.union([inner, pointer], {
      error: (issue) =>
        issue.code === 'invalid_union'
          ? innerMessage(issue.path ?? [], issue.errors[0] ?? [])
          : undefined,
    }),
  );
}
