import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SKILL = 'skills/prisma-composer-core-concepts/SKILL.md';
const skillPath = path.join(repoRoot, SKILL);

const WHY_AND_WHAT_TO_DO = `
Why: \`npm create prisma\` makes new apps. From the release that includes prisma/create-prisma#175, it gives them an AGENTS.md that tells coding agents to open this file and search it for the exact words "Building blocks" when the user wants sign-in, email, scheduled jobs or file uploads. Nothing updates that AGENTS.md, but \`prisma skills sync\` replaces the skill after an upgrade, so a rename here breaks those apps for good.
What to do: keep the path and the heading, or leave a SKILL.md at this path with the same \`metadata\` in its frontmatter, because it doesn't ship without that, and a "Building blocks" heading that says where its content went. If only one of the four jobs moves, say in that section where it is now.`;

describe('the names that the AGENTS.md of new apps points to', () => {
  it(`${SKILL} ships and has a heading that begins with "Building blocks"`, () => {
    assert.ok(existsSync(skillPath), `${SKILL} is missing.${WHY_AND_WHAT_TO_DO}`);
    const skill = readFileSync(skillPath, 'utf-8');
    assert.ok(
      /^[ \t]+library: (["']?)@prisma\/composer\1$/m.test(skill),
      `${SKILL} doesn't ship in @prisma/composer, because its frontmatter has no \`metadata.library: "@prisma/composer"\`.${WHY_AND_WHAT_TO_DO}`,
    );
    assert.ok(
      /^#{2,6} Building blocks\b/m.test(skill),
      `${SKILL} has no heading that begins with "Building blocks".${WHY_AND_WHAT_TO_DO}`,
    );
  });
});
