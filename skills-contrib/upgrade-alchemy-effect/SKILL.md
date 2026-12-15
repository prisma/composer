---
name: upgrade-alchemy-effect
description: >-
  How to upgrade `alchemy` and the `effect` constellation across this repo and keep them consistent for consumers: which packages pin what, how to update Composer's own copy of Alchemy's Prisma Cloud resources, why `effect` and every `@effect/*` companion move as one set, what breaks in a typical upgrade, and how to verify a standalone `npm install` still resolves a single `effect`. Use when asked to upgrade or bump alchemy, effect or `@distilled.cloud/prisma`, when taking a change to the Prisma Cloud resources from Alchemy or preparing one of ours for it, when a deploy dies inside an alchemy provider with a `TypeError` naming a missing combinator, when `check:npm-effect-resolution` fails, or when deciding whether the alchemy patch is still needed.
---

# Upgrade alchemy and effect

## Audience

Maintainers changing the `alchemy` or `effect` pins in this repo.

## Read this first

**Check what upstream ships before working around what we pin.** The pinned
version is not a constant, and treating it as one is expensive: TML-3158 was a
long chase through pinning, peer dependencies, and a CLI preflight (since
retired), all to keep
a consumer's tree away from an `effect` that alchemy 2.0.0-beta.59 could not
run — while a newer alchemy that had already fixed it sat on the registry the
whole time. One command would have shown it:

```bash
npm view alchemy dist-tags
npm view alchemy@<latest> peerDependencies
```

If alchemy's `effect` peer range has moved past our pin, the upgrade *is* the
fix. Reach for workarounds only after that check says otherwise.

## Why the versions move as a set

`effect` and its companions — `@effect/platform-node`, `@effect/platform-bun`,
`@effect/platform-node-shared` — each declare a peer that is
**floored at their own version**:

```jsonc
// @effect/platform-bun@4.0.0-rc.111
"peerDependencies": { "effect": "^4.0.0-rc.111" }
```

That caret is a range, not an exact pin: it accepts `4.0.0-rc.112` and stable
`4.x`, but nothing below `4.0.0-rc.111`. So an `effect` **older** than any
companion in the tree is unsatisfiable, and npm resolves that by installing a
*second* `effect`. Pinning every package in this repo to the same release is the
simple way to stay above every floor at once. Treat them as one constellation,
never as individual bumps.

alchemy sits on top with a deliberately loose range (`>=4.0.0-rc.115 || >=4.0.0` at beta.78). That range is what lets a stray dependency drag a different `effect` in.

## Two audiences, two failure modes

- **This workspace** uses pnpm, which only *warns* on a peer mismatch and keeps
  our pinned copy. A broken constellation is therefore invisible in-repo — CI
  and local dev stay green while consumers break.
- **Consumers** use npm, which hoists a satisfying version to the root of
  `node_modules`. alchemy imports whatever is at the root. Nothing we declare
  prevents this: an exact `peerDependencies` entry does **not** make npm fail —
  verified empirically, it warns, hoists the other copy anyway, and exits 0.
  Only the consumer's own `overrides` can force alchemy's copy.

That asymmetry is why `scripts/check-npm-effect-resolution.mjs` installs real
tarballs with real npm.

## What a consumer sees when the tree is wrong

Composer has no check of its own for a wrong `effect`. The app's
`prisma.config.ts` imports the extensions' `/control` entries in its `composer`
section, and those import alchemy, so a wrong `effect` fails the moment the
engine evaluates the config file, before any command runs. The error is the
engine's `CLI.CONFIG_UNREADABLE`, naming the file and carrying the module error,
for example `prisma.config.ts could not be evaluated: Schema.TaggedError is not
a function`. Only the consumer's package manager can fix that tree, usually
with an `overrides` entry that forces our pinned `effect`
(`docs/guides/deploying.md`). Keep the pins below exact and consistent so a bare
install never gets there.

## Steps

1. **Pick the target.** Read alchemy's latest peer range, then choose the newest release where *every* companion publishes a matching version:

   ```bash
   npm view alchemy dist-tags
   npm view alchemy@<version> peerDependencies
   for p in effect @effect/platform-node @effect/platform-bun \
            @effect/platform-node-shared; do
     echo "$p $(npm view $p version)"
   done
   ```

   alchemy's floor is not a compatibility promise. alchemy 2.0.0-beta.75 to beta.77 accept `effect` rc.112 and later, but call `Config.string`, which rc.113 removed, so they crash on it. Pin the `effect` release alchemy was built against: the newest one published before that alchemy release (`npm view effect time`).

   The two Distilled packages have their own version. Alchemy's Prisma provider for the target release names the one it was built with, so start from that, and take a newer one only when you need an API field it adds:

   ```bash
   npm view @alchemy.run/prisma@<version> dependencies
   ```

   Pin `@distilled.cloud/prisma` to it, and `@distilled.cloud/core` to the exact version `@distilled.cloud/prisma` depends on. `@alchemy.run/prisma` itself is not a dependency of Composer: we deploy with our own copy of it (see "Our copy of the Prisma Cloud resources").

2. **Find every pin.** `alchemy`, `@distilled.cloud/prisma`, `@distilled.cloud/core`, `effect` and the `@effect/platform-*` packages are pinned once, in the `catalog:` block of `pnpm-workspace.yaml`; every manifest says `catalog:`, and `pnpm pack` writes the resolved version into the published manifest. Check nothing outside the catalog pins them:

   ```bash
   grep -rln '"alchemy"\|"@alchemy.run/\|"@distilled.cloud/\|@effect/\|"effect"' --include=package.json . | grep -v node_modules
   ```

3. **Clear the patch key first.** `pnpm.patchedDependencies` is keyed by the
   exact version, so an alchemy bump leaves it pointing at a version that is no
   longer installed and the next install fails or silently skips the patch.
   Remove the entry now and re-create it in step 5 once you know whether it is
   still needed.
4. **Bump all of them to the same versions**, then `pnpm install`. Nothing may
   be left behind — a single stale companion reintroduces the second `effect`.
5. **Decide the patch** (see below): typecheck without it, and only re-create
   it against the new version if upstream still needs the fix.
6. **Update our copy of the Prisma Cloud resources**: see the next section.
7. **`pnpm typecheck`.** Expect real API breakage; see the classes below. Note
   that turbo stops at the first failing package, so run `pnpm exec tsc
   --noEmit` per package to see the true scope.
8. **`pnpm check:npm-effect-resolution`** (after building the two public
   packages). This is the consumer-facing proof.
9. **The E2E deploy jobs are the real bar.** An alchemy upgrade changes the
   deploy engine; a green typecheck says very little about it.

## Our copy of the Prisma Cloud resources

`packages/1-prisma-cloud/0-lowering/prisma-provider` is our copy of the resources in Alchemy's `@alchemy.run/prisma`, and the source of truth for Composer ([ADR-0071](../../docs/design/90-decisions/ADR-0071-composer-owns-its-prisma-cloud-resources.md)). Alchemy no longer adapts it for us, so an upgrade of `alchemy` or `@distilled.cloud/prisma` can need edits here. Read the package's README before editing a copied file.

**See what Alchemy changed.** Run the comparison against the version we copied and against the target:

```bash
node scripts/compare-prisma-provider.mjs > wip/compare-ours.txt
node scripts/compare-prisma-provider.mjs <target version> > wip/compare-target.txt
```

The first file holds only our own changes. Anything more in the second is a change Alchemy made. The `-` lines are theirs and the `+` lines are ours.

**Decide each of their changes:**

- **Take it** when the new `alchemy` or `@distilled.cloud/prisma` does not work without it, or when it fixes a bug our copy has too. Edit our file to match theirs, and add the `// Modified by Prisma:` first line only if the file still differs from the version named in `package.json`.
- **Leave it** otherwise. A difference harms nobody.
- Never take a change to a resource type id, an attribute name or the `triggers` salt. Existing deploy state depends on them, and `persisted-state.test.ts` fails.

Example: Alchemy 2.0.0-beta.88 uses a Distilled release that moved the Management API operations Prisma marks experimental from `@distilled.cloud/prisma/management` to `@distilled.cloud/prisma/unstable/management`. Bumping that client breaks the imports in our copy, and the fix is the import change Alchemy made.

When our copy has everything we want from the target version, set `upstream.version` in the package's `package.json` to it, and the version and commit in its README, so the next comparison starts there.

**Check it** with `bun test` in the package, then the typecheck of `@internal/prisma-provider` and the packages that use it.

**Send one of our changes to Alchemy.** Run the comparison against their newest release. The diff of the changed file is the patch, less what is only ours: the `// Modified by Prisma:` line and changes you are not sending. The same path under `packages/prisma/src` in their repository takes it. Open it from a session in their repository, following the [`upstream-alchemy-distilled`](../upstream-alchemy-distilled/SKILL.md) skill. Do not wait for their answer before releasing Composer.

## Pinning an unreleased alchemy build

The repo is on registry releases: `alchemy` 2.0.0-beta.87, `@distilled.cloud/prisma` and `@distilled.cloud/core` 1.0.0-rc.20, and `effect` with its companions at 4.1.4. History: Composer pinned a preview of alchemy-run/alchemy#3101 until beta.87 released it together with alchemy-run/distilled#1076. Those two changes let `PrismaEnvironment` and Distilled's `Credentials` omit the token, which `prisma deploy` needs to send every request through the engine's client. Use a preview only when you need a fix that no release contains yet.

alchemy publishes a preview of every commit on `main`, and of each pull request's head as `pr:<number>:<short sha>`. Pin it by commit, never by branch, in the `catalog:` block of `pnpm-workspace.yaml`:

```yaml
alchemy: https://pkg.alchemy.run/alchemy/<commit sha>
```

- **No release while a pin is a URL.** `check:publish-deps` (run by the publish workflow on every push to `main`) fails on any URL, git or `file:` dependency in a published package. Swap the pins for a registry release before merging to `main` expecting a publish.

- **The commit URL is immutable.** It redirects to a content-addressed tarball (`/alchemy/-/<sha256>.tgz`). The lockfile records the commit URL and the tarball's integrity.
- **A preview of `@distilled.cloud/prisma` works the same way.** If you pin one, pin `@distilled.cloud/core` to the exact URL its `package.json` names, or a second copy of core is installed.
- **Not every package has a preview.** `@alchemy.run/test` returns 404 at every commit, so nothing may depend on it (see the breakage classes).
- **Read the source at the commit**, not the docs: `git clone https://github.com/alchemy-run/alchemy && git checkout <sha>`, or extract the tarball into a gitignored `wip/` folder.
- **Move back to a registry version** once a release contains the commit: `npm view alchemy dist-tags`, then compare the release date with the commit date.

## The effect-family packages a consumer installs are pinned in the public packages

alchemy's `effect`-family ranges float past what its code supports (the upstream `TaggedErrorClass` drift), and a floater whose newest release names an `effect` peer that does not exist yet sends npm into hours of backtracking instead of an error (2026-09-11: `@effect/*@4.0.0-rc.114` published ahead of `effect`). Consumers carry no overrides block. Instead, the rule is:

**Pin exactly, in a public package's `dependencies`, every `effect`-family package that a consumer's install will contain.** A package is in the install when it is a regular dependency of `alchemy`, an optional peer that `alchemy` loads at runtime, or a package Composer's own code imports, our copy of the Prisma Cloud resources included. An optional peer that nothing loads is not installed by npm at all, so it gets no pin: pinning it would install it, and everything it depends on, for every consumer.

Today that is:

- `@prisma/composer` — `effect` itself.
- `@prisma/composer-prisma-cloud` — `@effect/platform-bun` and `@effect/platform-node`, which alchemy loads at runtime (`alchemy/Util/PlatformServices`, `alchemy/Http`; Composer's provider wiring also imports `@effect/platform-node`), and `@effect/platform-node-shared`, which both depend on. It also depends on `@distilled.cloud/prisma` and `@distilled.cloud/core`, which our copy of the resources imports; keep core at the exact version `@distilled.cloud/prisma` depends on, so npm installs one copy.

To apply the rule on an upgrade, read `dependencies` and `peerDependenciesMeta` in `alchemy/package.json`, and grep the built `dist/` of the public packages and the installed `lib/` of `alchemy` for imports of each `@effect/*` package.

History: beta.83 listed `@effect/sql-d1` and `@effect/sql-sqlite-do` as regular dependencies, so `@prisma/composer` pinned them, along with `@effect/vitest`, which it pinned on its own. Beta.84 no longer depends on the two SQL packages, and `@effect/vitest` is an optional peer that only `alchemy/Test/Vitest` loads. All three pins were dropped with the beta.84 bump. Dropping `@effect/vitest` also removed `vitest` and `vite` from every consumer's install.

`check-npm-effect-resolution` installs the tarballs bare and fails when the install backtracks or resolves a second `effect`. It installs once more with npm 10, the npm that Node 22 bundles, because npm 10 has crashed on packages the tree once contained (`vitest@4.1.x`); the shape stays as a guard for Node 22 users. The only case left to a consumer's own `overrides` is an app that pins a different `effect` itself (documented in `docs/guides/deploying.md`).

## Breakage classes seen in practice

- **Removed `effect` combinators.** `Schedule.both`/`Schedule.either`
  (intersection/union) disappeared at beta.97. `Schedule.both(spaced(x),
  during(y))` becomes `Schedule.spaced(x).pipe(Schedule.upTo({ duration: y }))`;
  `Schedule.max`/`Schedule.min` are the general replacements.
- **Stable Effect HTTP imports.** Effect 4 uses `effect/http/*`, replacing `effect/unstable/http/*`.
- **Alchemy lifecycle identity.** Since beta.82, provider fixtures supply `ResourceContext` (`logicalId`, `fqn`, `instanceId`, `type`) instead of `InstanceId`. Local Database, App and Bucket attributes also need `logicalId`; use `null` because local dev creates no platform rows.
- **Vitest 5 type tests.** Stable `@effect/vitest` requires Vitest 5. Type-only files need a registered test; keep ambient declarations outside its callback or use definite-assignment fixtures inside it.
- **Providers moved out of `alchemy` (2.0.0-beta.84).** `alchemy/Prisma` became the separate package `@alchemy.run/prisma`, which Composer has since replaced with its own copy. `alchemy` itself no longer depends on `@distilled.cloud/*` or the `@effect/sql-*` packages.
- **`alchemy/Test/Core` is gone (2.0.0-beta.84).** It moved to `@alchemy.run/test`, which is not published. Provider tests use `scratchStack` and `runScratch` from `@internal/prisma-provider/scratch-stack`, a port of the parts we used.
- **Real network calls in provider tests.** `Prisma.CustomDomain` waits up to about a minute for the hostname's CNAME on its authoritative nameservers before it registers a domain. Tests stub `node:dns/promises`, or use a hostname under `.test`, so the wait is skipped.
- **New adoption advice in engine or provider messages.** `withComposerAdvice` in the CLI rewrites Alchemy's `--adopt` and "explicit adoption" advice; its tests read every such message from the installed `alchemy` (`Plan.ts`, `Apply.ts`) and from our copy of the resources, and fail on one it does not rewrite. Add the new message to the rewrite list.
- **Typed provider errors (2.0.0-beta.87).** Every lifecycle method of a `ProviderService` must fail with `Provider.ProviderError` (`{ _tag: string; message?: string }`), not `unknown`. `Effect.tryPromise` sites pass `catch: toProviderError` from `@internal/core/deploy`, which keeps an error that already has a `_tag` and wraps any other in a `ProviderFailure` with the same message and the original as `cause`. The deploy reports a wrapped error as the error it wraps.
- **`PrismaEnvironment` holds an Effect (2.0.0-beta.87).** Alchemy runs it on every Management API request. Provide `Layer.succeed(Prisma.PrismaEnvironment, Effect.succeed({ ... }))`.
- **New required fields on alchemy's resource-handler context** (e.g. `fqn`).
  These surface only in the test fixtures that build the context by hand.
- **`exactOptionalPropertyTypes` vs alchemy's types.** See the patch section.
- **Error counts that go *up* after a fix.** TypeScript stops at the first bad
  argument, so repairing it exposes the next one. Rising counts mid-upgrade are
  normal, not a sign the fix was wrong.

## The alchemy patch

`patches/alchemy@<version>.patch` fixes one upstream type declaration:
`ResourceClassLike.Aliases` is `readonly string[]` (exact-optional) while
`ResourceClass.Aliases` is `readonly string[] | undefined`. Under this repo's
`exactOptionalPropertyTypes`, the second is not assignable to the first, so
**every** `Provider.effect` and `Provider.collection` call fails to compile —
45 errors across three packages at the time of writing. alchemy carries
`@ts-expect-error` at its own equivalent call sites, so this is upstream's
inconsistency, not our misuse.

**Do not work around it at the call sites.** That was tried: it needs a cast at
roughly twenty sites, and narrowing the argument type also destroys inference
for the second argument, which surfaces a fresh wave of errors. Adding
`| undefined` to the optional property fixes all of them at the source.

On every upgrade, check whether upstream has fixed it. With the
`pnpm.patchedDependencies` entry already removed in step 3:

```bash
pnpm install && (cd packages/1-prisma-cloud/0-lowering/lowering && pnpm exec tsc --noEmit)
```

Clean means the patch is obsolete: delete `patches/alchemy@<old>.patch` and
leave the config entry out. Still failing means re-create it against the new
version:

```bash
pnpm patch alchemy@<version>   # edit lib/Resource.d.ts, then patch-commit
```

History: alchemy 2.0.0-beta.67 needed the patch (`lowering` alone reported 17
errors without it); upstream fixed the declaration by 2.0.0-beta.74 and the
patch was deleted with that bump. The check above stays — the inconsistency
could regress in a future release.

## The @alchemy.run/node-utils patch

**Resolved — the patch was deleted with the beta.74 bump**: alchemy no longer
ships a file-lock module at all (`@alchemy.run/node-utils` 2.x exports only
`ignore`), so there is nothing left to patch. The history and the standing
check below stay, because the property it protected still matters.

The patch was
[alchemy-run/node-utils#6](https://github.com/alchemy-run/node-utils/pull/6)
("fix(lockfile): scope exit hooks to owned locks"), vendored against
node-utils 0.0.5. Without it, `lib/lockfile.js` called `exitHook(...)` at module scope, so merely
importing `alchemy` registered a SIGINT, a SIGTERM, and an `exit` listener on
the process. Composer's commands run inside the Prisma CLI engine, and the
engine owns the whole signal policy: the first Ctrl-C aborts the command and
waits for teardown, a second one force-exits. A stray SIGINT listener that
calls `process.exit(130)` on its own pre-empts that, killing the process while
the engine's cleanup is still running. The engine's family test suite asserts
that after a composer command's config evaluation the engine is the sole
SIGINT/SIGTERM listener, and that assertion is what fails if a stray listener
is ever reintroduced.

On every alchemy bump, build `@prisma/composer-prisma-cloud` and re-run the standing check (the CLI's signal-listeners test suite runs the same probe on `alchemy` alone):

```bash
cd packages/9-public/composer-prisma-cloud && node --input-type=module -e 'const c=()=>process.listenerCount("SIGINT")+process.listenerCount("SIGTERM");const b=c();await import("alchemy");await import("@prisma/composer-prisma-cloud/control");console.log(c()-b,"listeners registered by a bare import (must be 0)")'
```

## Keeping the regression check honest

`scripts/check-npm-effect-resolution.mjs` has three shapes: two healthy
installs and one adversarial tree where alchemy resolves an `effect` we did not
pin. Two things about it are easy to get wrong after an upgrade:

- **Do not assert the presence of a specific combinator.** That only ever stood
  in for "alchemy can run on this `effect`", and it breaks the moment upstream
  removes it for good reasons. `importAlchemy` answers the same question
  directly: it imports alchemy's root, `Output`, `Provider` and `Stack` entries
  from the installed app, which must succeed in the healthy shapes and fail in
  the adversarial one.
- **`WRONG_EFFECT` must stay a published version other than the pin.** The
  adversarial shape used to depend on a release whose peer sat *above* our pin;
  that stopped existing once the pin reached the newest beta, and the shape
  quietly stopped being adversarial. It now sets the version with an npm
  `override` instead, so it does not depend on what the registry publishes.

## Gotchas

- **A clean install before believing a failure.** Switching branches around a
  dependency change leaves stale `node_modules` that produce failures unrelated
  to the diff. `rm -rf node_modules && pnpm install` before diagnosing.
- **Compare against `main` before blaming the upgrade.** Some suites fail only
  under the fully parallel `turbo run test` and pass in isolation, on `main`
  too; and `@internal/streams` reports a large pre-existing typecheck error
  count from a third-party package's own source.
- **`pnpm dedupe` after the pins move**, so stale peer-resolution keys do not
  linger in the lockfile — but commit it separately, since it touches
  resolutions beyond the ones being upgraded.
- **`@prisma/composer`'s `dependencies.effect` must stay an exact version.**
  `check:npm-effect-resolution` reads it and fails on a range.

## What this skill does NOT do

- **Decide when to upgrade.** alchemy is pre-1.0 and moves fast; this is the
  procedure, not a schedule.
- **Upgrade unrelated dependencies.** Keep the constellation bump its own
  change so a deploy regression has one obvious suspect.
- **Publish.** See [`publish-npm-version`](../publish-npm-version/SKILL.md).
