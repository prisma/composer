# Handover: Composer's part of the coordinated ORM 8.0.0-rc.26 release

Written by prince-13 (Composer session), 2026-12-02, because the session is about to be rate limited. Read this first, then the transcript if you need detail.

- **Transcript of the session that did this work:** `/Users/Shared/claude-shared/handovers/prince-13-composer-orm-rc26-transcript.jsonl` (a copy of `~wmadden/.claude/projects/-Users-wmadden-Projects-prisma-composer--claude-worktrees-vibrant-aryabhata-297a59/a7bb98cb-7f85-4e0e-891b-fbcd3de9c539.jsonl`).
- **Manual QA report:** `/Users/Shared/claude-shared/handovers/prince-13-composer-orm-rc26-qa-report.md`.
- **This file is also on the pushed branch** `handover/prince-13-composer-orm-rc26` of prisma/composer, at `handovers/prince-13-composer-orm-rc26.md`.

## 1. The whole project

**Goal (Will's):** release Prisma ORM, Prisma Composer, the CLI Engine (`@prisma/cli-engine`) and the CLI (`prisma`, `@prisma/cli`) only once we are confident all four work together on the versions that will ship.

**Why it was hard:** ORM main had about 72 commits since its last release (8.0.0-rc.25), 25 of them breaking: its packages became peer dependencies of each other, every contract hash is computed in a new way, the contract *marker* was renamed the contract *signature*, Prisma's own tables moved from the schema `prisma_contract` to `prisma`, and more. Composer 0.40.0 (released) pins ORM rc.25 exactly; the CLI bundles Composer and the ORM. So all four had to move together.

**The plan** (coordinator's, at `/Users/wmadden/Projects/prisma/orm/wip/release-coordination-2026-12.md`):

1. Each repository's main is made to work with the others' main, tested against development builds. Nothing is released.
2. The coordinator runs an end-to-end check: a CLI built from its PR, with the ORM dev build and Composer's preview build, on a real project (fresh deploy and the upgrade path).
3. Release in order, each only on the coordinator's go: CLI Engine (not needed this time, it stays 0.10.4) → ORM 8.0.0-rc.26 → Composer → CLI (the CLI's `update-product-versions` workflow opens its release PR).

**Sessions** (talk to them with SendMessage, by id):

| Role | Name | Session id | Their PR |
| --- | --- | --- | --- |
| Coordinator | blackwell-57 | `local_c232e1ed-6196-4b81-9c22-7628f4e6f158` | — |
| ORM release | odin-65 | `local_95ce6de8-20b1-4e8d-8414-874ee29f9003` | prisma/orm#31327 (release PR, branch `release/8.0.0-rc.26`) |
| CLI | heraclitus-46 | `local_693610ca-3de4-4607-bf94-163c3b90e329` | prisma/prisma-cli#420 |
| ORM fix for `readAllSignatures()` | nyx-66 | `local_9f0fddb8-e423-48b1-a908-637b48d3d14e` | prisma/orm#31326 (merged, in dev.38) |
| Composer (was me) | prince-13 | — | prisma/composer#472 |

Shared notes folder for the group (read the siblings' notes): `/Users/wmadden/Library/Application Support/Claude/side-session-notes/local_c232e1ed-6196-4b81-9c22-7628f4e6f158/` — `orm-consumer-impact-list.md` (ORM changes by consumer), `orm-rc26-release-state.md` (ORM release state and go procedure), `cli-release-notes.md`.

**Where it stands (2026-12-02, about 12:30):**

- The coordinator's end-to-end check passed with Composer's preview at `09bceb9`, ORM dev.37 and CLI #420: fresh deploy and upgrade from 0.40.0, data kept.
- More ORM fixes are going into rc.26: prisma/orm#31326 (in dev.38), prisma/orm#31318 (prepared statements for `in` lists, in dev.39), and prisma/orm#31328 (list parameters on outer-joined tables, still open). **The final build is the dev build after #31328, probably dev.40.** The coordinator said to skip dev.39 and move once, to that final build. odin-65 checked #31318 against Composer: no code change needed. #31328 is a SQL-builder fix that Composer does not use.
- The `release/8.0.0-rc.26` branch is ORM main plus versions and docs only.

## 2. Composer's state

**PR:** prisma/composer#472, draft, branch `compat/orm-main` (pushed to the `bot` remote, `git@github-wmadden-electric:prisma/composer.git`), head `70cf1c20`. Title: `chore(deps)!: Composer moves to Prisma ORM 8.0.0-rc.26; users sign each deployed database by hand once`. The description (kept current, source in the old worktree's `wip/pr-body.md`) has a "Before this is marked ready" checklist. Auto-fix is on for it; auto-merge is not (merging to main does not publish; the version-bump PR does).

**What the PR changes**, in short (the PR description has it in full):

- Every manifest that lists `@prisma/orm-postgres` also lists `@prisma/orm-framework`, `-family-sql`, `-target-postgres`, `-toolchain` (the facade's new peers) and `temporal-polyfill`. `@prisma/composer-prisma-cloud` keeps the facade as a peer and the toolchain as a regular dependency at the same exact version (ADR-0046, amended).
- Root `pnpm.overrides` has `prisma>@prisma/orm-toolchain` at the ORM version, because the published `prisma` host (catalog pin 8.0.0-rc.35) depends on toolchain rc.25. `.drive/deferred.md` and the comment in `pnpm-workspace.yaml` say to delete it when the catalog moves to a `prisma` built on the workspace's ORM.
- `markerHash` → `signatureHash`; tests use `readSignature()`; the auth module's local bootstrap (`ensureLocalAuthSchema`) reads signatures through the control client's `readAllSignatures()` instead of SQL on `prisma_contract.marker`; the auth pack no longer runs its own head-hash check (the ORM does it on load).
- Every committed contract, snapshot, migration and ref was rewritten with the ORM's `contract-hash-inputs` script (from `prisma/orm` main, `upgrade-instructions/pending/contract-hash-inputs/`) and re-emitted. No storage hash changed on re-emit, so no migrations were added. Auth pack hash: `24a0762c…` → `cb2e6cac…`.
- Each PSL contract entry lists `requiredCapabilities: [...postgres17, ...postgresDriver]` (Prisma Postgres runs PostgreSQL 17.2).
- Clients are built with `verifyContractSignature: false` (ADR-0022: the deploy is the schema check; the ORM's default check now logs on every cold start). ADR-0055 amended.
- Docs: `docs/guides/deploying.md` has "Upgrading to Prisma ORM 8.0.0-rc.26" (deploy pending migrations on the old version first; upgrade in a release of its own; no going back after the first deploy; run the ORM's upgrade instructions and script; sign each existing database once with `prisma db sign --no-advance-ref`, `--force` where the policy permits only migrations; then deploy). The auth README has a matching section. ADR-0022 amended: a deploy still never runs `db sign`; the user signs by hand once, as in Composer 0.34.0.

**Decisions we made, with the coordinator (open to challenge on evidence):**

- Compatibility cannot pass CI against rc.25 (each ORM version refuses the other's contract files), so #472 stays a draft on dev pins and merges only after rc.26 is published, with rc.26 pins.
- Composer keeps ADR-0022 (no `db sign` in a deploy) and documents the manual signing step.
- `@prisma/orm-toolchain` as a peer of `@prisma/composer-prisma-cloud`: deferred (`.drive/deferred.md`), not in this release.

**Verified:**

- On ORM dev.38 (commit `b3209b9`): typecheck of every ORM-dependent package; the target's ORM tests (74) and the auth module's tests (24) pass.
- Manual QA on dev.37 (see the QA report): upgrade from Composer 0.40/rc.25 on Prisma Cloud for `orm-demo` and `auth-example` (auth pack space too), and local `prisma dev` for `orm-demo`; data kept. On dev.38: `auth-example` under local `prisma dev` and `startLocalAuthServer` upgrade paths. All test stacks destroyed.

**Expected CI failures until the rc.26 pins:**

- `npm install effect dedupe`: `@alchemy.run/prisma` has the optional peer `@prisma/orm-postgres ^8.0.0-rc.11`, which accepts `8.0.0-rc.26` but not `8.0.1-dev.N`. Same reason pnpm installs a second ORM copy under `node_modules/@alchemy.run/prisma`. Both go away with rc.26 pins.
- `Test (macos-latest)` at `70cf1c20` failed on the known flaky storage test "a ~16 MiB object round-trips…" (5 s timeout; it has also failed on main). That one job was re-run once; check its result.

## 3. Next steps

1. **Move the pins to the final ORM dev build after prisma/orm#31328** (the coordinator or odin-65 will send the version, probably `8.0.1-dev.40`). Pin the exact version, not `@dev`: npm sometimes serves only part of a new dev build for some minutes (seen with dev.38), so if the install cannot find a version, wait and retry.
   - In a fresh worktree of prisma/composer, check out `compat/orm-main`.
   - Replace the old dev version in every `package.json` that has it (`git grep -l 8.0.1-dev.38 -- '*package.json'`), including the root override.
   - `lockf -t 3600 /Users/Shared/claude-shared/heavy-command.lock pnpm install --no-frozen-lockfile`. **Never run `pnpm dedupe`**: it re-resolved react, arktype and others and broke unrelated tests; the lockfile must change only ORM entries. Then `node scripts/check-orm-pins.mjs`.
   - Typecheck: `lockf … pnpm exec turbo run typecheck --continue --filter=@internal/prisma-cloud --filter=@internal/auth --filter=@prisma/composer-prisma-cloud --filter=@prisma/example-orm-demo --filter=@prisma/example-auth --filter=@store/catalog --filter=@store/orders`.
   - Tests: in `packages/1-prisma-cloud/1-extensions/target`, `lockf … bun test --isolate` on the `src/__tests__/orm-*.ts` files (not the `.test-d.ts`); in `packages/1-prisma-cloud/2-shared-modules/auth`, `lockf … bun test src/__tests__/pack-conformance.integration.test.ts src/__tests__/local-server.integration.test.ts`.
   - Commit (two sign-offs, see below), push to `bot`, update the version in the PR description, wait for the `Preview Release` workflow on the new commit.
   - Send heraclitus-46 and the coordinator the commit and the **commit-addressed** preview links, `https://pkg.pr.new/prisma/composer/@prisma/<composer|composer-cli|composer-prisma-cloud>@<short sha>`. Use those, not the `@472` form: `@prisma/composer-prisma-cloud` names its `@prisma/composer` dependency by the commit address, and mixing the two installs two copies (the CLI's second-copy check then refuses).
   - No manual cloud runs unless the tests show Composer is affected (the coordinator's call).
2. **Move the pins to `8.0.0-rc.26` once the ORM publishes it** (odin-65 merges prisma/orm#31327 on the coordinator's go, then confirms `pnpm view @prisma/orm-postgres dist-tags.latest`).
   - Same steps as 1, with `8.0.0-rc.26`. The root override `prisma>@prisma/orm-toolchain` moves to rc.26 too (the published `prisma` still depends on rc.25 until the CLI release).
   - Check that the ORM's upgrade folder the guide names exists in the published package: `node_modules/@prisma/orm-postgres/skills/prisma-8/upgrading/app/upgrades/8.0.0-rc.25-to-8.0.0-rc.26/`. If its name differs, fix `docs/guides/deploying.md` step 4.
   - CI must pass, including `npm install effect dedupe`. Tick the PR checklist, mark it ready (`gh pr ready 472 -R prisma/composer`), get the approval it needs, and **merge only on the coordinator's go** (squash).
3. **The version-bump release.** Use the repository's `publish-npm-version` skill: it bumps to the next minor (0.41.0), propagates to every workspace package and opens `chore(release): v0.41.0`. **Merging that PR publishes to npm**, so merge it only on the coordinator's go, right after the ORM release (the coordinator wants Composer out soon after the ORM). Then tell the coordinator and heraclitus-46 the published version; the CLI's `update-product-versions` workflow opens the CLI release PR.
4. Afterwards (not blocking the release): the deferred items in `.drive/deferred.md` under "ORM 8.0.0-rc.26 upgrade"; delete the root override in the change that moves the catalog's `prisma` to a release built on rc.26.

## 4. Rules that apply (from Will's global guidance; read `/Users/Shared/claude-shared/CLAUDE.md`)

- Act as the `wmadden-electric` bot: push to the `bot` remote; commit with `git commit -s --trailer "Signed-off-by: Will Madden <madden@prisma.io>"`.
- Never run whole test suites or whole-repo builds; run only the files your change touches. Run every install, build, typecheck and test through `lockf -t 3600 /Users/Shared/claude-shared/heavy-command.lock <command>`. Pass this to any subagent.
- Every PR gets a `/drive-code-review` of the commit that merges; #472 had one (findings fixed). A pin-only change after it is a version bump, but if anything else changes, review again.
- PR descriptions go through the `write-pr-description` skill and a fresh reader.
- Report to the coordinator, not to Will. Ask Will only if something changes the design or what users are promised.
- Deploy credentials: `~/.config/prisma-compose/deploy.env` (never print them); deploys need `PRISMA_REGION=us-east-1`. Destroy every test stack you create.
- Scratch from the old session is in the old worktree's `wip/` (gitignored), including a second checkout at `wip/qa-main` (detached at `b3209b9`) that you can ignore.
