import { brand } from '@internal/foundation/brand';
import { blindCast } from '@internal/foundation/casts';
import type { Pointer } from '@internal/foundation/pointer';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { NodeId } from './graph-types.ts';
import type { ModuleInput, ModuleInputIsNotAValue } from './module-input.ts';
import type { ParamSource, SecretSource } from './node.ts';

declare global {
  interface PrismaComposerBrands {
    readonly 'prisma:value': unique symbol;
    readonly 'prisma:value-origin': unique symbol;
    readonly 'prisma:value-resource': unique symbol;
    readonly 'prisma:value-type': unique symbol;
  }
}

const VALUE: PrismaComposerBrands['prisma:value'] = brand('prisma:value');
// Core-only: where Load gets a value's real value. Symbol-keyed so a module body sees no member it could read.
const VALUE_ORIGIN: PrismaComposerBrands['prisma:value-origin'] = brand('prisma:value-origin');
const VALUE_RESOURCE: PrismaComposerBrands['prisma:value-resource'] =
  brand('prisma:value-resource');
// Type-only, never assigned: carries T so Value<number> is not a Value<string>.
declare const VALUE_TYPE: PrismaComposerBrands['prisma:value-type'];

export type { VALUE_TYPE };
export { VALUE, VALUE_ORIGIN, VALUE_RESOURCE };

/** Where Load gets a value's real value. Internal to core; not re-exported from the public barrel. */
export type ValueOrigin<T> =
  | {
      readonly kind: 'environment';
      /** Which deploy-time fact of the environment this is. Only the name exists today. */
      readonly fact: keyof EnvironmentFacts;
    }
  | {
      readonly kind: 'computed';
      readonly dependencies: readonly Value<unknown>[];
      readonly compute: (values: readonly unknown[]) => T;
    }
  | {
      readonly kind: 'input';
      /** The address of the module whose input this field is. */
      readonly module: string;
      /** The key path inside that module's input; `[]` is the whole input, which Load refuses wherever it is passed on. */
      readonly path: readonly string[];
    }
  | {
      readonly kind: 'source';
      readonly sourceKind: 'param';
      /** How an error names the source. */
      readonly label: string;
      readonly resource: NodeId | undefined;
      /** The source itself. Not enumerable, so a copy's origin compares equal and the origin holds no cycle. */
      readonly source: ParamSource;
    }
  | {
      readonly kind: 'source';
      readonly sourceKind: 'secret';
      /** How an error names the source. */
      readonly label: string;
      /** The app secrets key that holds the secret's value. `undefined` for a secret source built without one. */
      readonly secretsKey: string | undefined;
      readonly resource: NodeId | undefined;
      /** The source itself. Not enumerable, so a copy's origin compares equal and the origin holds no cycle. */
      readonly source: SecretSource;
    };

/** The origin of a module input field. Internal to core. */
export type InputOrigin = Extract<ValueOrigin<unknown>, { readonly kind: 'input' }>;

/** The origin of a deploy target's source. Internal to core. */
export type SourceOrigin = Extract<ValueOrigin<unknown>, { readonly kind: 'source' }>;

/**
 * A stand-in a module body passes wherever a `T` is accepted (ADR-0062): `environment.name`, an input field, a `resolve()` result or a target's source.
 * A deploy-time value is known by the end of Load; a runtime value's real value at deploy is a pointer.
 */
export interface Value<T> {
  readonly [VALUE]: true;
  readonly [VALUE_TYPE]?: T;
  readonly [VALUE_ORIGIN]: ValueOrigin<T>;
}

/** A value known only at boot (ADR-0062): its real value at deploy is a `Pointer<T>`, which names the variable on the platform that the service reads at boot. */
export type RuntimeValue<T> = Value<Pointer<T>>;

/** The tuple of real-value types a dependency tuple stands for: what `resolve()`'s `fn` receives. */
export type RealValuesOf<D extends readonly unknown[]> = {
  readonly [K in keyof D]: D[K] extends Value<infer T> ? T : never;
};

/**
 * `true` when `T` is a `Pointer` or holds one, through arrays and plain object types.
 * It looks eight levels deep, so a recursive type such as `PlainData` ends; Load checks deeper.
 */
type HoldsPointer<T, Depth extends readonly unknown[] = []> = Depth['length'] extends 8
  ? false
  : T extends Pointer<unknown>
    ? true
    : T extends readonly (infer E)[]
      ? HoldsPointer<E, [...Depth, unknown]>
      : T extends Record<PropertyKey, unknown>
        ? HoldsPointer<T[keyof T], [...Depth, unknown]>
        : false;

/** `true` for a real-value type a `resolve()` function can compute with: one that holds no pointer. `any` and `unknown` pass; Load checks those. */
type IsDeployTime<T> = 0 extends 1 & T ? true : true extends HoldsPointer<T> ? false : true;

/** The type error an author sees for a dependency that is not a deploy-time value. */
type NotDeployTime =
  'a resolve() dependency must be a deploy-time value, never a value known only at boot or a field wrapped with field(); to compute with an input field, declare it plain';

/** A dependency `resolve()` accepts only to refuse it with a message: a module body's whole `input`. */
type RefusedDependency = ModuleInput<StandardSchemaV1>;

/** `D` with each dependency that is not a deploy-time value replaced by the message saying so. */
type DeployTimeDependencies<D extends readonly (Value<unknown> | RefusedDependency)[]> = {
  readonly [K in keyof D]: D[K] extends Value<infer T>
    ? IsDeployTime<T> extends true
      ? D[K]
      : NotDeployTime
    : D[K] extends RefusedDependency
      ? ModuleInputIsNotAValue
      : D[K];
};

/** Plain data: what a `resolve()` function may return. */
export type PlainData =
  | string
  | number
  | boolean
  | null
  | readonly PlainData[]
  | { readonly [key: string]: PlainData };

/**
 * A value computed from other values. `fn` receives the dependencies' real
 * values as one tuple, in order, and returns plain data. Each dependency must
 * be a deploy-time value: listing a runtime value or a field wrapped with
 * `field()` fails to compile, and Load refuses a dependency whose real value
 * holds a pointer. Load runs `fn` after every module body, with `provision`
 * disabled (ADR-0062). `fn` must be a pure function of its dependencies: a
 * deploy runs it in two processes.
 */
export function resolve<const D extends readonly (Value<unknown> | RefusedDependency)[], T>(
  dependencies: DeployTimeDependencies<D>,
  fn: (values: RealValuesOf<D>) => T,
): Value<T> {
  if (!Array.isArray(dependencies)) {
    throw new Error('resolve() requires a tuple of values as its first argument.');
  }
  const checked = dependencies.map((dependency: unknown, index): Value<unknown> => {
    if (!isValue(dependency)) {
      throw new Error(
        `resolve() dependency at index ${index} is not a value — list environment.name or another resolve() result.`,
      );
    }
    return dependency;
  });
  if (typeof fn !== 'function') {
    throw new Error('resolve() requires a function as its second argument.');
  }
  const frozenDependencies: readonly Value<unknown>[] = Object.freeze(checked);
  const compute = blindCast<
    (values: readonly unknown[]) => T,
    'fn is typed against RealValuesOf<D>; Load supplies exactly that tuple'
  >(fn);
  return Object.freeze({
    [VALUE]: true as const,
    [VALUE_ORIGIN]: Object.freeze({
      kind: 'computed' as const,
      dependencies: frozenDependencies,
      compute,
    }),
  });
}

/** True if `value` is a `Value`, a source included (checks the brand only, never a prototype). */
export function isValue(value: unknown): value is Value<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    blindCast<Record<PropertyKey, unknown>, 'reading the value brand off an unknown object'>(value)[
      VALUE
    ] === true
  );
}

/** True for an object whose prototype is `Object.prototype` or `null`: the only objects Load walks into. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Where Load gets `value`'s real value. Internal to core. */
export function originOf<T>(value: Value<T>): ValueOrigin<T> {
  return value[VALUE_ORIGIN];
}

/** The deploy-time facts a module body receives, each as a value (ADR-0062). */
export interface EnvironmentFacts {
  /** The environment's name, as `--environment` gave it. */
  readonly name: Value<string>;
}

/** The real values of the environment facts: what Load is given for the environment being loaded. */
export type EnvironmentRealValues = {
  readonly [K in keyof EnvironmentFacts]: EnvironmentFacts[K] extends Value<infer T> ? T : never;
};

/** The one `environment` object every module body receives. */
export const environmentFacts: EnvironmentFacts = Object.freeze({
  name: Object.freeze({
    [VALUE]: true as const,
    [VALUE_ORIGIN]: Object.freeze({ kind: 'environment' as const, fact: 'name' as const }),
  }),
});
