import { blindCast } from './casts.ts';

/**
 * The symbol registered under `key`, typed as the one `unique symbol` every
 * installed copy of the declaring package shares: each module that owns a brand
 * adds it to the global `PrismaComposerBrands`, under its `Symbol.for` text
 * (ADR-0076). A released key never changes its meaning.
 */
export function brand<K extends keyof PrismaComposerBrands>(key: K): PrismaComposerBrands[K] {
  return blindCast<
    PrismaComposerBrands[K],
    'Symbol.for returns the one symbol registered under this text, and the interface declares one unique symbol per text'
  >(Symbol.for(key));
}

/** What each instance of a class keeps to itself. */
export interface HiddenState<S> {
  set(owner: object, state: S): void;
  /** Throws for an object the class's constructor did not make, such as a copy of an instance. */
  of(owner: object): S;
}

/**
 * Private state for a class that crosses installed copies of a package. A
 * private member would make the class a different type in every copy
 * (ADR-0076), so the state lives beside the instances and not in them.
 */
export function hiddenState<S>(): HiddenState<S> {
  const states = new WeakMap<object, { readonly state: S }>();
  return {
    set: (owner, state) => {
      states.set(owner, { state });
    },
    of: (owner) => {
      const held = states.get(owner);
      if (held === undefined) {
        throw new TypeError('This object is a copy: it does not hold what the original holds.');
      }
      return held.state;
    },
  };
}
