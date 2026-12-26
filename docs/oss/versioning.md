# Versioning

This page covers the **version contract** Prisma Composer offers, and the
**mechanism** that delivers it. The first half is the policy you can rely on; the
second half is the procedure maintainers follow to honour it.

## Pre-1.0: not Generally Available yet

Composer is not Generally Available (GA) and stays at `0.x` versions until it is. From its first GA release it follows the [Prisma versioning and support policy](https://www.prisma.io/docs/versioning-and-support), as Prisma ORM does. [ADR-0072](../design/90-decisions/ADR-0072-composer-stays-0x-until-ga-then-follows-prismas-versioning-policy.md) says what that will cover and what must be true first. Until then:

- **Any minor may contain breaking changes.** A `0.43.0` → `0.44.0` upgrade may remove APIs, change behaviour, the `deploy` section of `prisma.config.ts`, the commands, the deploy state, or the addresses and IDs of deployed resources.
- **Fixes go into the newest release only.** Once `0.44.0` ships, `0.43.x` receives no further updates.
- **Every release's notes list each breaking change and what to do,** including whether deployed environments must be destroyed and deployed again. The release pull request carries them in `docs/releases/v<version>.md` ([format](../releases/README.md)); see [Cut the next minor](#procedure-cut-the-next-minor).
- **Install matching versions.** Each release names one exact Prisma ORM release, and each `prisma` release depends on one exact Composer version. An application lists its Composer packages at the version its `prisma` carries, and its ORM packages at the versions of the ORM release that Composer release names (an ORM package that is still early access has its own, such as 8.0.1-ea.0).

You can always read a single number, the root [`package.json`](../../package.json) `version` of any commit, and know exactly what you have.

## Lockstep across the workspace

Every workspace package — publishable, private, and the workspace root — carries the
same `version`. One read of root `package.json` answers "what version is this code?"
for the entire repository.

- The published packages (`@prisma/composer`, `@prisma/composer-cli` and `@prisma/composer-prisma-cloud` — the only publishable packages, all under `packages/9-public/`, ADR-0027) publish at the same version, and each pins its workspace siblings to that **exact** version.
- Private packages (the `@internal/*` workspace packages, build config, examples,
  tests) are never published but still version in lockstep, so a contributor
  cloning any commit sees one consistent answer. `pnpm publish` skips them via
  `"private": true`.

If lockstep ever broke, the "one read of root tells you everything" invariant would be
silently violated, and the publish-time gate that reads the root version would be
building on a false assumption.

## Dist-tag convention

- **`latest`** — the most recent stable release; the default for `npm install @prisma/composer`. A release reaches `latest` only when a maintainer promotes it (see [Promote a release to `latest`](#promote-a-release-to-latest)). Merging a release PR never moves it.
- **`next`** — every release, as soon as its release PR merges, so it always names the newest release. A release waits here until it is promoted, for example while Composer, Prisma ORM and the `prisma` CLI are checked together on their published versions.
- **`dev`** — a `<base>-dev.N` build of every push to `main`, release or not. **No stability promise** — may be yanked freely.

## Who can publish

- Pushing to `main` / merging a release PR is restricted to maintainers.
- The [`Publish to npm`](../../.github/workflows/publish.yml) workflow uses
  [npm OIDC trusted publishing](https://docs.npmjs.com/trusted-publishers) — there is
  **no long-lived `NPM_TOKEN` in repository secrets**, so a leaked secret cannot be
  used to publish out-of-band. Each published tarball carries an
  [npm provenance attestation](https://docs.npmjs.com/generating-provenance-statements)
  tying it to this repository and the workflow run that produced it (provenance requires
  the repo to be public, which it is).
- Only a run of the same workflow with `promote-version` set moves `latest`, and it also signs in to npm through trusted publishing, so it needs no npm token either. npm lets a workflow move a package's dist-tags only when the package's trusted publisher has "Allow npm dist-tag" ticked, so every published package has it ticked on its `publish.yml` trusted publisher. No npm token is stored anywhere (see [Promote a release to `latest`](#promote-a-release-to-latest)).
- The `Publish to npm` workflow only produces a real publish from `main`. Its dry-runs are permitted from any branch via `workflow_dispatch` (see below); every step that mutates external state is independently guarded. A promotion likewise moves `latest` only from `main`.

## Mechanism: how we deliver the contract

The version we ship is the **`version` field of the root
[`package.json`](../../package.json)**. The publish workflow reads this value at the
workflow's git ref and refuses to publish anything else. There is no dispatch input to
override the version and no separate release-manifest file.

- [`scripts/set-version.ts`](../../scripts/set-version.ts) enforces lockstep: one
  invocation walks every workspace `package.json`, writes the requested version, and
  rewrites internal `workspace:` deps to `workspace:<version>` (which pnpm turns into an
  exact `X.Y.Z` pin at publish time).
- [`scripts/determine-version.ts`](../../scripts/determine-version.ts) composes the version + dist-tag for a run: a push to `main` whose root `version` differs from the previous tip is a **release bump** → publish `<base>` under `next` + a GitHub Release + a `<base>-dev.N` build under `dev`; otherwise → `<base>-dev.N` under `dev`.
- [`scripts/check-publish-deps.mjs`](../../scripts/check-publish-deps.mjs) is a
  pre-publish gate: it packs every publishable tarball and fails the publish if any
  resolved `package.json` would carry a `workspace:` / `catalog:` specifier or a
  non-exact internal pin into the registry. Internal packages are identified by
  workspace membership (not the `@prisma/` scope, which is shared with external Prisma
  packages such as `@prisma/management-api-sdk`).
- [`scripts/publish-packages.mjs`](../../scripts/publish-packages.mjs) publishes the
  packages in parallel and is idempotent: a version already on the registry is treated
  as a no-op, so re-running after a partial failure completes cleanly.

Because the trigger is a change to the root `version`, **"merge the release PR" is the
publish trigger** — there is no separate dispatch step for a normal release.

## Procedure: cut the next minor

1. From a clean `main`, run **`pnpm bump-minor`** in a fresh branch. It reads the root version at `HEAD`, computes the next minor (`0.1.0` → `0.2.0`), stamps every workspace `package.json`, regenerates `pnpm-lock.yaml` (CI installs with `--frozen-lockfile`, so a bump committed without the lockfile fails every job), and writes `docs/releases/v<version>.md` with a placeholder, if that file doesn't exist yet.
2. **Write the release notes** in `docs/releases/v<version>.md`: each breaking change since the previous release and what a user does about it, including whether deployed environments must be destroyed and deployed again, or "None.". The file may already hold entries that earlier pull requests added: keep them, and replace only the placeholder. Read the pull requests merged since the previous tag to find them. CI's `check:release-notes` step fails a release pull request while the file is missing, has no text under its headings, or still holds the placeholder.
3. Open a PR titled `chore(release): v<version>`. CI runs normally.
4. **Merge it.** The push to `main` changes the root version, so the `Publish to npm` workflow recognises a release bump. It publishes every package at `<version>` under `next`, cuts a GitHub Release whose notes are the release notes file followed by GitHub's list of merged pull requests, notifies prisma-cli (whose `update-product-versions` workflow reads Composer's `next` tag first), and publishes a `<version>-dev.1` build under `dev`.
5. **Promote it** when users should get it: see [Promote a release to `latest`](#promote-a-release-to-latest).

If a release's publish fails, re-run the failed workflow run. If that is not possible, run **Actions → Publish to npm → Run workflow** from `main` with the dist-tag `next` and dry-run unchecked: it re-publishes the release under `next` and skips packages already on npm. Manual runs refuse `latest` and `dev`.

Between releases, every merge to `main` publishes a `<base>-dev.N` build under `dev` — useful for `npm install @prisma/composer@dev` reproductions.

## Promote a release to `latest`

Run the [`Publish to npm`](../../.github/workflows/publish.yml) workflow by hand with `promote-version` set to a published release's version, and it publishes nothing: it moves `latest` to that release on every package the release published (the packages in `packages/9-public/` at the release's tag). Its `dry-run` switch is on by default, and its `allow-downgrade` switch is off. Leave `dist-tag` at `next`: a promotion refuses any other value, and a publish refuses `allow-downgrade`. A promotion runs in three jobs, so that the promotion job that moves tags meets no code from the repository and no repository write access:

- **check** cannot sign in to npm and can only read the repository. It runs [`scripts/promote-release.ts`](../../scripts/promote-release.ts) from the workflow's own ref against the release's tag, `v<version>`, which it checks out as data only. A dry run ends here, and may come from a branch, to try a change to the workflow. It refuses unless:
  - a real run is on `main`;
  - the tag's commit is on `main`, and the release's GitHub Release exists;
  - every package has the version on npm;
  - every Prisma ORM version the release pins is on npm, and the ORM's `latest` is not newer than it. If it is newer, users would get this release with an ORM it was not released with: release Composer on that ORM, or move the ORM's `latest` back first. If the ORM's `latest` has not reached the pinned version yet, the check passes, and a notice on the run's page names the versions the promotion will wait for;
  - no package's `latest` would move back to an older release, unless the run sets `allow-downgrade`.
- **promote** runs only on a real run from `main`, in the `npm-promote` environment. It is the only promotion job that can sign in to npm, through trusted publishing, and it has no repository permissions and checks out nothing: it uses the plan the check job wrote, and checks each name and version in it. Moving a tag through trusted publishing needs npm 11.21.0 or later, newer than the runner's own, so the job first installs a pinned npm, outside any checkout and without running install scripts. It then takes three steps:
  1. It checks that npm lets it move tags on every package, by adding and removing a throwaway tag named for the run, `promote-check-<run id>-<attempt>`, on the release's version. A tag new to the run means its add is a real write, and no tag anyone else uses is touched. If npm refuses any of them, it names them all and stops, and nothing moves, so `latest` is never split across releases. So promoting the release that `latest` already names checks every package's permission and changes nothing else.
  2. It waits until every ORM version the release pins is the ORM's `latest`. See [Start the ORM's promotion and Composer's together](#start-the-orms-promotion-and-composers-together).
  3. It moves `latest` for every package not already there, in name order. `prisma`'s promotion takes `@prisma/composer-prisma-cloud`, the last one, as the sign that all have moved, so a new package that sorts after it needs a change in prisma/prisma-cli too. A rerun of this job alone reuses the plan, which may be older than what is now at `latest`, so it first checks again that no package's `latest` would move back to an older release, unless the run sets `allow-downgrade`. A run that failed partway finishes when re-run.
- **mark-latest** gives the release's GitHub Release GitHub's "Latest" mark, unless the current Latest release is newer and the run does not set `allow-downgrade`. It cannot sign in to npm.

The `npm-promote` environment accepts runs from `main` only and has a required reviewer, so a real promotion waits until a maintainer approves the run. The person who starts the run may approve it, so the approval is a deliberate pause before tags move, not a second person's check. A repository admin sets both under the repository's **Settings → Environments**. A dry run does not use the environment.

### Run a promotion

1. Run the checks with a dry run: `gh workflow run publish.yml -R prisma/composer --ref main -f promote-version=<version>`. Its log lists the packages and the ORM pins it compared, and says which ORM versions a real promotion would wait for.
2. Run the promotion: `gh workflow run publish.yml -R prisma/composer --ref main -f promote-version=<version> -f dry-run=false`, and approve the run when GitHub asks.

### Start the ORM's promotion and Composer's together

You do not have to finish the ORM's promotion before you start Composer's. Start both and approve them in either order. Composer's promote job reads the ORM's `latest` from the registry every 15 seconds, and moves nothing until every ORM version the release pins is there. So `latest` still moves for the ORM first, then for Composer.

- The job waits up to 60 minutes after it starts, then fails with nothing moved, and names the ORM versions that are not at `latest`. Promote the ORM, then re-run the failed job, and approve it if GitHub asks again. It reads every pinned version again.
- It fails at once, with nothing moved, if the ORM's `latest` is a newer release than a pinned version.
- If the ORM's promotion fails or is rejected, Composer's keeps waiting until its limit. Repair the ORM's promotion within that time, or cancel Composer's run.
- Only one real promotion of Composer runs at a time. A run that waits holds up the next one, such as an urgent rollback, so cancel the waiting run first. That is safe: it has moved nothing.

`pnpm promote-together <prisma version> --no-dry-run` in [prisma/prisma-cli](https://github.com/prisma/prisma-cli/blob/main/docs/oss/versioning.md) starts the promotions of the ORM, Composer and `prisma` for you.

### The permission to move tags

**If the promotion says npm refused a tag change and npm's message says the trusted publisher cannot manage dist-tags,** those packages' trusted publishers do not have "Allow npm dist-tag" ticked. Any other refusal, such as a network error, needs only a new run. A package maintainer opens each package's settings on npmjs.com (`https://www.npmjs.com/package/<name>/access`), ticks "Allow npm dist-tag" on its `publish.yml` trusted publisher, and runs the promotion again. A new package needs this once, as soon as it has a trusted publisher (see [One-time setup: trusted publishing](#one-time-setup-trusted-publishing-maintainers)); until then, every promotion stops before moving anything. The `npm trust` command cannot set this permission, so it is set on the website. The box applies to every job in `publish.yml`, not only to the promotion jobs; the next paragraph says what that exposes.

**What the environment's approval protects.** It protects the workflow as it is on `main`. npm checks only the workflow's file name, not the branch or the environment, and the permission applies to the whole file. So a modified copy of `publish.yml` on another branch, started by hand or by a push to that branch, could move tags without approval, and so could code that the publish job runs, such as a build script or a dependency. Anyone who can push a branch to this repository can make such a copy. The same copy or code could already publish a new version under any tag, `latest` included, so the added exposure is small, but it is not nothing: a tag move can point `latest` back at an older real version, perhaps one with a known vulnerability, and unlike a publish it adds no version with provenance that would show what happened. We accepted that in exchange for reusing each package's existing trusted publisher. A separate trusted publisher for promotion, limited to the `npm-promote` environment, would close the gap, but npm expires a new trusted publisher that does not publish within two days, and its documentation does not say whether a tag move counts.

### Roll `latest` back

Rolling `latest` back to an older Composer release works the same way, with `-f allow-downgrade=true`, but one repository at a time: first the ORM, then Composer, then `prisma`. Start each run after the one before it has finished. The check refuses a rollback unless the ORM's `latest` is exactly the version that release pins.

Moving Composer's `latest` back by hand (`npm dist-tag add <package>@<version> latest`, for each package) is a last resort: `@prisma/composer-prisma-cloud` takes the ORM as an exact peer dependency, so installing it and the ORM both at `latest` then fails, and GitHub's "Latest" mark stays on the newer release until you move it (`gh release edit v<version> --latest`).

## Validating publish changes

Before merging anything that touches the publish pipeline, run the workflow's dry-run:
**Actions → Publish to npm → Run workflow**, leave **dry-run** checked. It builds, packs,
runs the dependency gate, and does `pnpm publish --dry-run` — no registry writes, no
GitHub Release. This is safe from any branch.

After changing the promotion jobs of `publish.yml` or `scripts/promote-release.ts`, run the same workflow on your branch with `promote-version` set to the newest release's version and **dry-run** left checked. Its check job runs your branch's script against that release's tag and changes nothing. The job that moves the tags runs only from `main`, so its steps are covered by `scripts/promote-workflow.test.mjs`.

## One-time setup: trusted publishing (maintainers)

npm's trusted publishing is configured on each package's settings page, and **npm
cannot publish the initial version of a package via OIDC** — the package must already
exist before you can enable a trusted publisher (unlike PyPI). So the first release is a
one-time manual bootstrap; every release after that goes through the workflow:

_Completed 2026-07-12 for the packages published then; kept as the procedure for any future
package (e.g. a new `@prisma/composer-<target>`)._

1. **Create the package once, with a token.** On a machine logged in to npm as a
   user with publish rights to the `@prisma` scope: `pnpm install && pnpm build`,
   then `node scripts/publish-packages.mjs --tag latest`. This publishes the
   publishable packages (those in `packages/9-public/`) at the current root
   version with correct exact-pinned deps.
2. **Configure a trusted publisher on each published package** at
   `npmjs.com/package/<name>/access` → *Trusted Publisher* → GitHub Actions:
   - Organization or user: `prisma`
   - Repository: `composer`
   - Workflow filename: `publish.yml`
   - Environment: leave blank
   - Allowed actions: **npm publish** and **Allow npm dist-tag**. The second lets a promotion move the package's `latest`; `npm trust` cannot set it, so tick it on the website.
3. From then on, remove any token you used and let the workflow publish via OIDC.
