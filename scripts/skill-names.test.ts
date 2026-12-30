import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SKILL = 'skills/prisma-composer-core-concepts/SKILL.md';
const skillPath = path.join(repoRoot, SKILL);
const DECLARING_AND_READING_A_VALUE = [
  'provision(variable(',
  'provision(variable.secret(',
  'input()',
];

const WHY = `
Why: \`npm create prisma\` makes new apps. From the release that includes prisma/create-prisma#175, it gives them an AGENTS.md that tells coding agents to open this file and search it for one of two exact texts: "Building blocks" when the user wants sign-in, email, scheduled jobs or file uploads, and \`provision(variable\` when the user wants a setting that can change without changing the code, or the app needs a key for another service. Nothing updates that AGENTS.md, but \`prisma skills sync\` replaces the skill after an upgrade, so a rename here breaks those apps for good.`;

const KEEP_THE_FILE = `${WHY}
What to do: keep the path, or leave a SKILL.md at this path with the same \`metadata\` in its frontmatter, because it doesn't ship without that, and with both texts where agents can read on: this test checks them too.`;

const KEEP_THE_HEADING = `${WHY}
What to do: keep the heading, or leave a "Building blocks" heading that says where its content went. If only one of the four jobs moves, say in that section where it is now.`;

const KEEP_THE_WORDS = `${WHY}
What to do: explain how to declare and read a value in the first "##" section that contains \`provision(variable\`, whatever its heading is. That section has to show ${DECLARING_AND_READING_A_VALUE.map((text) => `\`${text}\``).join(', ')}. If the explanation moves to another file, leave a short section here that shows them and says where it is now. If an earlier section only mentions \`provision(variable\`, write that mention differently. If Composer renames these calls, keep the words \`provision(variable\` in the section that explains the new ones, say there what replaced them, and put the new calls in this test's list.`;

describe('the names that the AGENTS.md of new apps points to', () => {
  const readSkill = () => (existsSync(skillPath) ? readFileSync(skillPath, 'utf-8') : '');

  it(`${SKILL} ships in @prisma/composer`, () => {
    assert.ok(existsSync(skillPath), `${SKILL} is missing.${KEEP_THE_FILE}`);
    assert.ok(
      /^[ \t]+library: (["']?)@prisma\/composer\1$/m.test(readSkill()),
      `${SKILL} doesn't ship in @prisma/composer, because its frontmatter has no \`metadata.library: "@prisma/composer"\`.${KEEP_THE_FILE}`,
    );
  });

  it('has a heading that begins with "Building blocks"', () => {
    assert.ok(
      /^#{2,6} Building blocks\b/m.test(readSkill()),
      `${SKILL} has no heading that begins with "Building blocks".${KEEP_THE_HEADING}`,
    );
  });

  it('explains how to declare a value where `provision(variable` first appears', () => {
    const section = readSkill()
      .split(/^(?=## )/m)
      .find((text) => text.includes('provision(variable'));
    assert.ok(
      section !== undefined,
      `${SKILL} doesn't contain \`provision(variable\`.${KEEP_THE_WORDS}`,
    );
    const firstLine = section.split('\n', 1)[0] ?? '';
    const place = firstLine.startsWith('## ')
      ? `the section "${firstLine}"`
      : 'the part before the first "##" heading';
    const missing = DECLARING_AND_READING_A_VALUE.filter((text) => !section.includes(text));
    assert.ok(
      missing.length === 0,
      `${SKILL} first contains \`provision(variable\` in ${place}, which doesn't explain how to declare and read a value: it has no ${missing.map((text) => `\`${text}\``).join(', ')}.${KEEP_THE_WORDS}`,
    );
  });
});
