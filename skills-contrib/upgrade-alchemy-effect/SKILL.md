---
name: upgrade-alchemy-effect
description: >-
  How to upgrade `alchemy` and the `effect` constellation across this repo and keep them consistent for consumers: which packages pin what, how to update Composer's own copy of Alchemy's Prisma Cloud resources, why `effect` and every `@effect/*` companion move as one set, what breaks in a typical upgrade, and how to verify a standalone `npm install` still resolves a single `effect`. Use when asked to upgrade or bump alchemy, effect or `@distilled.cloud/prisma`, when taking a change to the Prisma Cloud resources from Alchemy or preparing one of ours for it, when a deploy dies inside an alchemy provider with a `TypeError` naming a missing combinator, when `check:npm-effect-resolution` fails, or when deciding whether alchemy needs a patch.
---

# Upgrade alchemy and effect

For maintainers changing the `alchemy`, `@distilled.cloud/*` or `effect` pins in this repo.

**Check what upstream ships before working around what we pin.** When a consumer's tree or a deploy breaks on our versions, run `npm view alchemy dist-tags` and read the newest release's peers first. If alchemy's `effect` peer range has moved past our pin, the upgrade is the fix.

## Why the versions move as a set

`effect` and its companions (`@effect/platform-node`, `@effect/platform-bun`, `@effect/platform-node-shared`) each declare an `effect` peer with their own version as the lowest allowed: `@effect/platform-node` 4.2.0 wants `effect ^4.2.0`. If any companion is newer than `effect`, npm installs a second `effect` to satisfy it, and alchemy imports whichever copy is at the root of `node_modules`. A deploy then dies inside alchemy with a `TypeError`. Pinning them all to the same release avoids that.

You will not see this break in the workspace. pnpm only warns about a peer mismatch and keeps our copy, while consumers use npm. An exact entry in our `peerDependencies` does not help: npm warns, installs the other copy and exits 0. That is why `scripts/check-npm-effect-resolution.mjs` installs the real tarballs with real npm. A consumer with a wrong tree gets `CLI.CONFIG_UNREADABLE` when `prisma.config.ts` loads, and can only fix it with their package manager's `overrides` (`docs/guides/deploying.md`).

## Steps

1. **Pick the alchemy and `effect` versions.**

   ```bash
   npm view alchemy dist-tags
   npm view alchemy@<version> peerDependencies
   npm view alchemy time
   npm view effect time
   ```

   Take the newest `effect` published before that alchemy release, inside alchemy's peer range, for which every companion has the same version. Alchemy's range is not a promise that it runs: some releases accepted a later `effect` that had removed a function they call.

2. **Pick the Distilled versions.** Start from the `@distilled.cloud/prisma` version that Alchemy's own Prisma provider names, then check that it accepts your `effect`:

   ```bash
   npm view @alchemy.run/prisma@<version> dependencies
   npm view '@distilled.cloud/prisma@>=<that version>' version peerDependencies.effect
   ```

   If it does not accept your `effect`, take the oldest newer release that does. For alchemy 2.0.0-beta.88 that is rc.24: the provider names rc.23, which accepts only `effect ~4.1.7`, while alchemy needs `~4.2.0`. Take a still newer one only for an API field it adds. Pin `@distilled.cloud/core` to the exact version that `@distilled.cloud/prisma` depends on.

3. **Find every place the old versions are written.** The pins are in the `catalog:` block of `pnpm-workspace.yaml`, and every manifest says `catalog:`. The first command must find no version outside it. The second finds the old version in prose and metadata; run it for each version you change:

   ```bash
   git grep -nE '"(alchemy|effect|@alchemy.run/[^"]+|@distilled.cloud/[^"]+|@effect/[^"]+)": "[^c]' -- '*package.json'
   git grep -nF '<old version>' -- . ':!pnpm-lock.yaml'
   ```

   Leave `upstream.version` in `prisma-provider/package.json` and the version in that package's README until our copy is updated (see the next section).

4. **If alchemy is patched, remove its `patchedDependencies` entry.** The entry names an exact version, so after a bump it points at one that is not installed. There is no patch today; see "Patching alchemy".

5. **Bump them all together**, then run `pnpm install`. Run `pnpm dedupe` afterwards and commit it on its own, because it also touches packages you are not upgrading.

6. **Update our copy of the Prisma Cloud resources**: see the next section.

7. **Typecheck.** Expect real API breakage. turbo stops at the first package that fails, so run `pnpm exec tsc --noEmit` in each affected package to see all of it.

8. **Build the two public packages, then run `pnpm check:npm-effect-resolution`** and the signal listener check below.

9. **Let the deploy jobs in CI run.** The upgrade changes the deploy engine, and a passing typecheck says little about that.

## Our copy of the Prisma Cloud resources

`packages/1-prisma-cloud/0-lowering/prisma-provider` is our copy of the resources in Alchemy's `@alchemy.run/prisma`, and the source of truth for Composer ([ADR-0071](../../docs/design/90-decisions/ADR-0071-composer-owns-its-prisma-cloud-resources.md)). Nobody adapts it to a new `alchemy` or `@distilled.cloud/prisma` for us. Read the package's README before you edit a copied file.

### Take Alchemy's changes

**See what they changed** between the version our copy came from (`upstream.version` in the package's `package.json`) and the target:

```bash
mkdir -p wip
node scripts/compare-prisma-provider.mjs <our version> <target version> > wip/alchemy-changes.patch
```

It prints a diff of each file we copied, and lists the files that are new. The published package has no tests, so compare those in a clone of `https://github.com/alchemy-run/alchemy`:

```bash
git diff v<our version> v<target version> -- packages/integration-tests/test/Prisma
```

**Decide each change:**

- **Take it** when the new `alchemy` or `@distilled.cloud/prisma` does not work without it, or when it fixes a bug our copy has too. Edit our file to match theirs. Add the `// Modified by Prisma:` first line only if the file then differs from the target version.
- **Leave it** otherwise. A difference harms nobody.
- **Take a test change only with the source change it covers.**
- **Never take a change to a resource type id, an attribute name or the `triggers` salt.** Existing deploy state depends on them, and `persisted-state.test.ts` fails.

**`Providers.ts` is different.** Alchemy's also supplies the credentials, HTTP client and retry policy. Ours is only a tag, and Composer supplies those in `packages/1-prisma-cloud/0-lowering/lowering/src/providers.ts`. Read their diff of `Providers.ts`, and make any change we need there. No type error or test may tell you that one is missing.

**Check it** with `bun test` in the package, then typecheck it and the packages that use it.

**Record the new version** once every change is taken or left: set `upstream.version`, and the version and commit in the README. This prints a release's commit:

```bash
gh api repos/alchemy-run/alchemy/commits/v<version> --jq .sha
```

### Send one of our changes to Alchemy

1. Run `mkdir -p wip && node scripts/compare-prisma-provider.mjs > wip/ours.patch`. It compares our copy with the version named by `upstream.version`, so what Alchemy changed after that version is not in the patch. It already leaves out our `// Modified by Prisma:` lines and `Providers.ts`, which are never sent.
2. Delete the changes you are not sending: whole hunks, from one `@@` line to the next, or a whole file's diff. Never delete single lines, because each `@@` line counts the lines of its hunk and git rejects the patch when the count is wrong. In the middle of an upgrade, changes you have taken from a newer Alchemy version show up as ours until `upstream.version` names that version. Delete those too, or finish the upgrade first.
3. In a clone of their repository on an up-to-date `main`, run `git apply --check <absolute path of wip/ours.patch>`. If it fails because they changed the same lines, apply it with `git apply --3way` and resolve the conflicts.
4. Open it from a session in their repository, following the [`upstream-alchemy-distilled`](../upstream-alchemy-distilled/SKILL.md) skill. Leave our tests out: Alchemy wants a test against the live platform, which that session writes.

Do not wait for their answer before releasing Composer.

## Pinning an unreleased alchemy build

Use a preview only when you need a fix that no release contains. alchemy publishes one for every commit on `main`, and for each pull request's head as `pr:<number>:<short sha>`. Pin it by commit, never by branch, in the `catalog:` block:

```yaml
alchemy: https://pkg.alchemy.run/alchemy/<commit sha>
```

- **No release while a pin is a URL.** `check:publish-deps`, which the publish workflow runs on every push to `main`, fails on any URL, git or `file:` dependency in a published package. Return to a registry version before merging to `main`.
- **Previews of `@distilled.cloud/prisma` work the same way.** Pin `@distilled.cloud/core` to the exact URL its `package.json` names, or a second copy of core is installed.
- **Not every package has a preview.** `@alchemy.run/test` has none and is not on npm, so nothing may depend on it.
- **Read the source at that commit**, not the docs.

## Which packages the public packages pin

Consumers have no `overrides` from us, and alchemy's ranges let npm pick a version that breaks. So:

**Pin exactly, in a public package's `dependencies`, every `effect`-family package that a consumer's install will contain.** That is every regular dependency of `alchemy`, every optional peer `alchemy` loads at runtime, and every package Composer's own code imports. Do not pin an optional peer that nothing loads: npm would not install it, and the pin would add it and its dependencies to every consumer's install.

Today that is:

- `@prisma/composer`: `effect`. It must stay an exact version; `check:npm-effect-resolution` fails on a range.
- `@prisma/composer-prisma-cloud`: `@effect/platform-bun` and `@effect/platform-node`, which alchemy loads at runtime; `@effect/platform-node-shared`, which both depend on; and `@distilled.cloud/prisma` and `@distilled.cloud/core`, which our copy of the resources imports.

On an upgrade, check the list again: read `dependencies` and `peerDependenciesMeta` in `alchemy/package.json`, and search the built `dist/` of the public packages and the installed `lib/` of `alchemy` for imports of each `@effect/*` package.

## What breaks

- **Distilled's default retry policy is too short for a deploy from 1.0.0-rc.21.** Up to rc.20 it retried 8 times over about 20 seconds. Since rc.21 it retries twice, starting at 50 ms, with a shared retry budget. Composer sets no policy of its own, so after the bump a deploy gives up on a failing Management API call much sooner, and no type error or test shows it. Add `Layer.provideMerge(Layer.succeed(Retry.Retry, DeployRetry.policy))` to `livePrismaProviders` in the lowering's `providers.ts`, with `Retry` from `@distilled.cloud/prisma` and `DeployRetry` from `alchemy/DeployRetry` (in alchemy from 2.0.0-beta.88). It keeps the earlier behaviour. Add a test that a call is retried more than twice.
- **Operations move to `@distilled.cloud/prisma/unstable/management`** when the platform marks them experimental. Distilled rc.21 did this, and the imports in our copy break until they follow.
- **New adoption advice in engine or provider messages.** `withComposerAdvice` in the CLI rewrites Alchemy's `--adopt` and "explicit adoption" advice. Its tests read every such message from the installed `alchemy` and from our copy, and fail on one it does not rewrite. Add the new message to the rewrite list.
- **Provider errors must be typed.** Every lifecycle method of a `ProviderService` fails with `Provider.ProviderError`, not `unknown`. Give `Effect.tryPromise` the option `catch: toProviderError` from `@internal/core/deploy`, which keeps the original error as `cause`.
- **New required fields on Alchemy's lifecycle context** show up only in test fixtures that build the context by hand.
- **Provider tests can make real DNS calls.** `Prisma.CustomDomain` waits up to about a minute for the hostname's CNAME. Stub `node:dns/promises`, or use a hostname under `.test`, which skips the wait.
- **The error count can rise after a fix.** TypeScript stops at the first bad argument, so repairing one shows the next.

## Patching alchemy

Patch alchemy only for a fault in its own types or code that has no fix in a release. One such fault has occurred: `Aliases` was `string[] | undefined` on `ResourceClass` but optional without `undefined` on `ResourceClassLike`, so under our `exactOptionalPropertyTypes` every `Provider.effect` and `Provider.collection` call failed to compile. If that returns, add `| undefined` to the property in `lib/Resource.d.ts` with `pnpm patch alchemy@<version>` and `pnpm patch-commit`. Do not cast at the call sites: it takes about twenty casts, and narrowing the first argument breaks inference for the second.

On the next upgrade, typecheck without the patch. If that is clean, delete the file under `patches/` and its `patchedDependencies` entry.

## The signal listener check

Importing `alchemy` must not register a SIGINT or SIGTERM listener. Composer's commands run inside the Prisma CLI engine, where the first Ctrl-C aborts the command and waits for teardown. A listener that exits the process by itself kills it while cleanup is still running. An alchemy dependency has done this before, so after building `@prisma/composer-prisma-cloud`, run:

```bash
cd packages/9-public/composer-prisma-cloud && node --input-type=module -e 'const c=()=>process.listenerCount("SIGINT")+process.listenerCount("SIGTERM");const b=c();await import("alchemy");await import("@prisma/composer-prisma-cloud/control");console.log(c()-b,"listeners registered by a bare import (must be 0)")'
```

The CLI's signal-listeners test runs the same check on `alchemy` alone.

## Keeping the npm check honest

`scripts/check-npm-effect-resolution.mjs` runs two healthy installs, one of them with the npm 10 that Node 22 bundles, and one install where alchemy resolves an `effect` we did not pin. If you have to change it:

- **Do not assert that a particular `effect` function exists.** Upstream removes functions for good reasons. `importAlchemy` imports alchemy's entry points instead, which must work in the healthy installs and fail in the other.
- **`WRONG_EFFECT` must stay a published version other than our pin**, and one alchemy cannot run on, or the third install stops testing anything.

## Before you believe a failure

- Switching branches across a dependency change leaves a stale `node_modules`. Run `rm -rf node_modules && pnpm install` first.
- Check whether it fails on `main` too. Some suites fail only when everything runs in parallel, and `@internal/streams` has many type errors from a third-party package's source.

## What this skill does not do

- **Decide when to upgrade.** This is the procedure, not a schedule.
- **Upgrade unrelated dependencies.** Keep this change on its own, so a deploy regression has one suspect.
- **Publish.** See [`publish-npm-version`](../publish-npm-version/SKILL.md).
