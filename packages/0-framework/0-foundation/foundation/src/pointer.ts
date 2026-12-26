/** A pointer: what a value known only at boot holds at deploy. It names the variable on the platform that the service reads at boot, and records whether that variable holds a secret. */
import { brand } from './brand.ts';
import type { SecretString } from './secret.ts';

declare global {
  interface PrismaComposerBrands {
    readonly 'prisma:pointer': unique symbol;
    readonly 'prisma:pointer-type': unique symbol;
  }
}

const POINTER: PrismaComposerBrands['prisma:pointer'] = brand('prisma:pointer');
// Type-only, never assigned: carries T so a Pointer<string> is not a Pointer<SecretString>.
declare const POINTER_TYPE: PrismaComposerBrands['prisma:pointer-type'];

export type { POINTER_TYPE };
export { POINTER };

/** Whether the variable a pointer names holds a secret. */
export type PointerKind = 'secret' | 'plain';

interface PointerWithKind<T, K extends PointerKind> {
  readonly [POINTER]: K;
  readonly [POINTER_TYPE]?: T;
}

/** The real value at deploy of a value known only at boot: it names the variable on the platform that holds the text of a `T`. Its kind is `'secret'` when `T` is a `SecretString` and `'plain'` otherwise. */
export type Pointer<T> = PointerWithKind<
  T,
  unknown extends T ? PointerKind : T extends SecretString ? 'secret' : 'plain'
>;

/** A plain pointer of any data type: what `isPlainPointer()` narrows to. */
export type PlainPointer = PointerWithKind<unknown, 'plain'>;

function kindOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return Reflect.get(value, POINTER);
}

/** True for a plain pointer: a value known only at boot that is not a secret. */
export function isPlainPointer(value: unknown): value is PlainPointer {
  return kindOf(value) === 'plain';
}

/** True for a secret pointer: a value known only at boot whose variable holds a secret. */
export function isSecretPointer(value: unknown): value is Pointer<SecretString> {
  return kindOf(value) === 'secret';
}
