import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sameDeclarations } from './declaration-tokens.mjs';

const formatted = `// GENERATED FILE
import type {
  CodecTypes as PgTypes,
  StorageHashBase,
} from '@prisma/orm-postgres/contract-types';

export type StorageHash =
  StorageHashBase<'0d5d4382'>;
export type Widget = {
  readonly id: string;
  readonly label: string | null;
};
`;

const minified = `/* GENERATED FILE */ import type { CodecTypes as PgTypes, StorageHashBase, } from "@prisma/orm-postgres/contract-types"; export type StorageHash = StorageHashBase<'0d5d4382'>; export type Widget = { readonly id: string; readonly label: string | null; };`;

describe('sameDeclarations', () => {
  it('treats a minified snapshot and a formatted file with the same declarations as the same', () => {
    assert.equal(sameDeclarations(minified, formatted), true);
  });

  it('tells apart files whose declarations differ', () => {
    assert.equal(sameDeclarations(minified, formatted.replace('string | null', 'string')), false);
    assert.equal(sameDeclarations(minified, formatted.replace("'0d5d4382'", "'0d5d4383'")), false);
  });
});
