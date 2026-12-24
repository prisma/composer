import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SKILL = 'skills/prisma-composer-core-concepts/SKILL.md';
const skillPath = path.join(repoRoot, SKILL);

const WHY =
  "The AGENTS.md that create-prisma writes into a new app sends coding agents to this file and heading by name. The app's owner keeps that AGENTS.md and nothing updates it, but `prisma skills sync` replaces the skill on every upgrade, so a rename leaves those apps pointing at nothing.";

describe('the names that the AGENTS.md of existing apps points to', () => {
  it(`${SKILL} has a heading that begins with "Building blocks"`, () => {
    assert.ok(
      existsSync(skillPath),
      `${SKILL} is missing. ${WHY} Keep the folder and file name, or leave a SKILL.md there that says where its content went.`,
    );
    assert.ok(
      /^#{2,6} Building blocks\b/m.test(readFileSync(skillPath, 'utf-8')),
      `${SKILL} has no heading that begins with "Building blocks". ${WHY} Keep the heading, or leave one with that name that says where its content went.`,
    );
  });
});
