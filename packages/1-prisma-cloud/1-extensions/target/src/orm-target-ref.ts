/** What a `postgres()` node's `targetRef` accepts. No heavy imports: the authoring entry checks a literal with it. */

/** The ORM's name for the commit's own contract, the one `prisma.config.ts` emits. */
export const CONTRACT_TARGET_REF = '@contract';

/** The ORM's grammar for a ref name (`validateRefName` in `@prisma/orm-toolchain/migration-tools/refs`), copied so the authoring entry imports nothing of the toolchain. */
const REF_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\/[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const FULL_HASH = /^(sha256:)?[0-9a-f]{64}$/;

const ACCEPTED =
  'It takes the name of a ref in migrations/app/refs/, or "@contract" for the contract this commit emits.';

/** Why `value` is not a target ref, or `undefined` when it is one. */
export function targetRefProblem(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return `targetRef is ${JSON.stringify(value) ?? String(value)}. ${ACCEPTED}`;
  if (value === CONTRACT_TARGET_REF) return undefined;
  if (value.startsWith('@')) {
    return `targetRef "${value}" is not accepted. ${ACCEPTED} A deploy never migrates to "@empty" or "@db".`;
  }
  if (FULL_HASH.test(value)) {
    return `targetRef "${value}" is a contract hash. ${ACCEPTED} Record the hash in a ref with \`prisma migration ref set <name> <hash>\` and name the ref.`;
  }
  if (!REF_NAME.test(value) || value.includes('..')) {
    return `targetRef "${value}" is not a ref name. ${ACCEPTED} A ref name is lowercase letters, digits and dashes, in parts joined by "/".`;
  }
  return undefined;
}
