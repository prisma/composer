import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withComposerAdvice } from '@internal/cli/composer-advice';

const sourceRoot = path.resolve(import.meta.dir, '..');

const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const joinedLiterals = (source: string) => source.replace(/["`]\s*\+\s*["`]/g, '');

const adoptionMessagesIn = (source: string) =>
  joinedLiterals(withoutComments(source)).match(
    /"[^"\n]*\badoption\b[^"\n]*"|`[^`]*\badoption\b[^`]*`/g,
  ) ?? [];

test("a Composer user never sees a resource's advice to rerun with adoption, which they cannot do", () => {
  const messages = fs
    .readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.startsWith('__tests__'))
    .flatMap((file) => adoptionMessagesIn(fs.readFileSync(path.join(sourceRoot, file), 'utf8')));

  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) {
    expect(withComposerAdvice(message)).not.toMatch(/explicit adoption|adoption enabled/);
  }
});
