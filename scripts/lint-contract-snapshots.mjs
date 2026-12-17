#!/usr/bin/env node
// Committed copies of one contract must carry the same emitted types.
//
// The copies are compared as TypeScript tokens, so whitespace and comments do
// not count: the ORM writes a snapshot's `contract.d.ts` minified, and the
// project's emitted `contract.d.ts` is formatted for people to read. A file
// that does not parse is reported, never compared.
//
// The repo commits the same contract in more than one place: a project's
// emitted `contract.json` + `contract.d.ts`, and the content-addressed
// `migrations/snapshots/<hex>/` entry every generated `migration.ts` imports
// its bookend contracts from. Nothing re-derives those together.
//
// `contract.d.ts` carries type-level material that is not part of the
// contract's hash — the `AggregateTypes` block, for one. So a re-emit can
// leave every hash untouched, update the emitted types, and silently strand
// the store's copy. `migration plan` reads the store's copy, so the stale
// types are what a regenerated migration would import. That is not
// hypothetical: the 8.0.0-rc.1 upgrade did exactly this to all five stores.
//
// Files are grouped by canonical contract content, NOT by storage hash. The
// storage hash covers the `storage` subtree alone, so two genuinely different
// contracts can share one — an app contract and the same schema with an
// extension pack registered, for instance — and grouping by hash reports them
// as a conflict when nothing is wrong.
//
// Usage: node scripts/lint-contract-snapshots.mjs

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { declarationTokens, sameTokens } from './declaration-tokens.mjs';

function trackedJson() {
  return execFileSync('git', ['ls-files', '-z', '*.json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

/** Emitted-type files grouped by the canonical content of the contract beside them. */
const byContract = new Map();

for (const file of trackedJson()) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    continue;
  }
  if (typeof parsed?.storage?.storageHash !== 'string') continue;
  const types = join(dirname(file), 'contract.d.ts');
  const key = canonical(parsed);
  const group = byContract.get(key) ?? [];
  // A copy with no emitted types beside it is recorded rather than skipped:
  // deleting one is the same drift this checks for, and skipping would shrink
  // the group below the two members a comparison needs — passing silently.
  const entry = { file, types: existsSync(types) ? types : undefined };
  if (!group.some((member) => member.file === entry.file)) group.push(entry);
  byContract.set(key, group);
}

// The ORM currently writes an extension's snapshot with a placeholder
// `export {};` in place of its types. Such a snapshot has no types to drift,
// as long as no migration imports it.
const importedSnapshots = new Set(
  execFileSync('git', ['ls-files', '-z', '*migration.ts'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
    .flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/snapshots\/([0-9a-f]{64})\//g)])
    .map((match) => match[1]),
);

function isSnapshotPlaceholder(member, tokens) {
  const hash = /\/migrations\/snapshots\/([0-9a-f]{64})\//.exec(member.file)?.[1];
  return hash !== undefined && !importedSnapshots.has(hash) && tokens.join('') === 'export{};';
}

const problems = [];
let compared = 0;
let skippedPlaceholders = 0;

for (const members of byContract.values()) {
  if (members.length < 2) continue;
  const typed = members.filter((member) => member.types !== undefined);
  const untyped = members.filter((member) => member.types === undefined);

  if (typed.length > 0) {
    for (const member of untyped) {
      problems.push(
        `${member.file}\n    has no contract.d.ts beside it, but the same contract at ${typed[0].file} does`,
      );
    }
  }
  if (typed.length < 2) continue;

  const tokensOf = (file) => {
    try {
      return declarationTokens(readFileSync(file, 'utf8'));
    } catch (error) {
      problems.push(`${file}\n    does not parse: ${error.message}`);
      return undefined;
    }
  };
  const withTokens = typed
    .map((member) => ({ ...member, tokens: tokensOf(member.types) }))
    .filter((member) => member.tokens !== undefined);
  const placeholders = withTokens.filter((member) => isSnapshotPlaceholder(member, member.tokens));
  skippedPlaceholders += placeholders.length;
  const comparable = withTokens.filter((member) => !placeholders.includes(member));
  if (comparable.length < 2) continue;
  compared += 1;
  const [first, ...rest] = comparable;
  for (const member of rest) {
    if (!sameTokens(member.tokens, first.tokens)) {
      problems.push(`${member.types}\n    differs from ${first.types}`);
    }
  }
}

if (problems.length > 0) {
  console.error(
    '✖ contract-snapshots: committed copies of one contract carry different emitted types:\n',
  );
  for (const problem of problems) console.error(`  ${problem}`);
  console.error(
    "\nRun `pnpm contracts:emit`. If a snapshot under migrations/snapshots/<hash>/ still differs, the ORM does not rewrite it while its contract.json is unchanged. If it is an extension's snapshot, delete its folder and run `pnpm contracts:emit` again. If it is the application's, delete its folder and run `prisma migration plan --from <ref>` in its project, naming a ref that points at that snapshot's hash; its error says how to write the snapshot again. Do not copy the formatted contract.d.ts over a snapshot; the ORM writes snapshots minified.",
  );
  process.exit(1);
}

console.log(
  `✔ contract-snapshots: ${compared} contract(s) agree across every committed copy; ${skippedPlaceholders} extension snapshot(s) with the ORM's placeholder types not compared`,
);
