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
