import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sameDeclarations } from './declaration-tokens.mjs';

const formatted = `// GENERATED FILE
import type {
  CodecTypes as PgTypes,
  StorageHashBase,
} from '@prisma/orm-postgres/contract-types';

/** The storage hash. */
export type StorageHash =
  StorageHashBase<'0d5d4382'>;
export type Url = \`https://\${string}/x\`;
export type Widget = {
  readonly id: string;
  readonly label: string | null;
};
`;

const minified = `/* GENERATED FILE */ import type { CodecTypes as PgTypes, StorageHashBase, } from "@prisma/orm-postgres/contract-types"; export type StorageHash = StorageHashBase<'0d5d4382'>; export type Url = \`https://\${string}/x\`; export type Widget = { readonly id: string; readonly label: string | null; };`;

describe('sameDeclarations', () => {
  it('treats a minified snapshot and a formatted file with the same declarations as the same', () => {
    assert.equal(sameDeclarations(minified, formatted), true);
  });

  it('tells apart a changed type, string, modifier or member order', () => {
    assert.equal(sameDeclarations(minified, formatted.replace('string | null', 'string')), false);
    assert.equal(sameDeclarations(minified, formatted.replace("'0d5d4382'", "'0d5d4383'")), false);
    assert.equal(sameDeclarations(minified, formatted.replace('readonly id', 'id')), false);
    const swapped = formatted.replace(
      '  readonly id: string;\n  readonly label: string | null;',
      '  readonly label: string | null;\n  readonly id: string;',
    );
    assert.equal(sameDeclarations(minified, swapped), false);
  });

  it('reads a template literal type whole, so text after a hole still counts', () => {
    assert.equal(
      sameDeclarations('type A = `a${string}b c`;', 'type A = `a${string}b    c`;'),
      false,
    );
    assert.equal(
      sameDeclarations(
        'type A = `${string}//x`; type B = 1;',
        'type A = `${string}//x`; type B = 2;',
      ),
      false,
    );
  });

  it('tells apart types written in JSDoc type syntax', () => {
    assert.equal(sameDeclarations('type A = ?string;', 'type A = ?number;'), false);
  });

  it('tells apart strings that differ only inside an escape', () => {
    assert.equal(sameDeclarations("type A = 'a\\nb';", "type A = 'a\\tb';"), false);
    assert.equal(sameDeclarations("type A = 'it\\'s';", 'type A = "it\'s";'), true);
  });

  it('refuses a file that does not parse, such as one with conflict markers', () => {
    const conflicted =
      'type A = 1;\n<<<<<<< HEAD\ntype B = 1;\n=======\ntype B = 2;\n>>>>>>> other\n';
    assert.throws(() => sameDeclarations(conflicted, 'type A = 1;\ntype B = 1;\n'));
    assert.throws(() => sameDeclarations("type A = 'open;", "type A = 'open;"));
  });
});
