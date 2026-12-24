/**
 * A value wrapper that redacts everywhere except the one explicit reader,
 * `expose()`. Sensitivity is carried by the TYPE (`SecretBox<T>`), not a flag a
 * sink must remember to check: `String(box)`, template interpolation,
 * `JSON.stringify`, and `console.log`/`util.inspect` all print `[REDACTED]`, so
 * a secret can't leak through an accidental log or serialization.
 *
 * Every box carries a brand property keyed by the registered symbol
 * `Symbol.for('prisma:secret-box')`, which is what `isSecretString` checks. A
 * symbol key is invisible to `JSON.stringify` and `Object.keys`, so the box's
 * public shape still matches the platform's own `secrecy` type
 * (pdp-control-plane).
 */
import { brand } from './brand.ts';
import { blindCast } from './casts.ts';

const REDACTED = '[REDACTED]';

declare global {
  interface PrismaComposerBrands {
    readonly 'prisma:secret-box': unique symbol;
  }
}

const SECRET_BOX: PrismaComposerBrands['prisma:secret-box'] = brand('prisma:secret-box');

// An interface, because a class with a private field is a different type in every installed copy.
export interface SecretBox<T> {
  readonly [SECRET_BOX]: true;
  /** The sole explicit door to the wrapped value. */
  expose(): T;
  toString(): string;
  toJSON(): string;
  valueOf(): string;
  [Symbol.toPrimitive](): string;
}

export const SecretBox: new <T>(value: T) => SecretBox<T> = class SecretBox<T> {
  readonly [SECRET_BOX] = true;

  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  expose(): T {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  valueOf(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED;
  }
};

/** The common case: a secret string. */
export type SecretString = SecretBox<string>;

/**
 * True for a redacting secret box — what a schema's secret leaf checks
 * (ADR-0042). Reads the brand rather than `instanceof`, so a box from a
 * duplicated module copy in a bundle counts and a look-alike does not.
 */
export function isSecretString(value: unknown): value is SecretString {
  return (
    typeof value === 'object' &&
    value !== null &&
    blindCast<Record<PropertyKey, unknown>, 'reading the secret-box brand off an unknown object'>(
      value,
    )[SECRET_BOX] === true
  );
}
