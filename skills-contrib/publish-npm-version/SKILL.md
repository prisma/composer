---
name: publish-npm-version
description: >-
  Cuts the next minor release of Prisma Composer: bumps the root
  package.json version, propagates it to every workspace package in lockstep,
  and opens a PR titled "chore(release): v<next-version>". When a maintainer
  merges the PR, the `Publish to npm` workflow runs automatically and publishes
  the new version to npm under dist-tag `next`, plus a matching GitHub Release
  whose notes the PR carries; users get it when a maintainer promotes it to
  `latest`. Use when a maintainer asks to "cut the next minor",
  "bump to the next version", "open a release PR", or "prepare a publish PR".
---

# Publish next npm version

## Audience

Maintainers who can push branches and open PRs. Invoke this **locally**, not as a
GitHub Action — a PR opened by a workflow's `GITHUB_TOKEN` does not trigger CI,
which defeats the point of a reviewable release.

## Background reading

Read [`docs/oss/versioning.md`](../../docs/oss/versioning.md) first — it is the
policy this skill mechanises: the root-`package.json` source of truth, the
lockstep guarantee, the dist-tag convention, and the full procedure (this skill
is the "open the bump PR" step; **merging the PR is the publish trigger** — there
is no separate dispatch step).

## Pre-flight

Confirm you can fetch from `origin` (`git fetch origin main` succeeds). The skill
works in a fresh worktree off `origin/main`, so your current worktree is left
undisturbed.

## Steps

1. **Fresh worktree off `origin/main`:**
   ```bash
   git fetch origin main
   git worktree add -b chore/release-vNEXT ../release-vNEXT origin/main
   cd ../release-vNEXT
   pnpm install --frozen-lockfile
   ```
2. **Bump.** `pnpm bump-minor` reads the root version at `HEAD`, computes the next
   minor (`0.2.0` → `0.3.0`), stamps every workspace `package.json` in
   lockstep (rewriting internal `workspace:` deps to the new version),
   regenerates `pnpm-lock.yaml` to match, and writes
   `docs/releases/v<version>.md` with a placeholder, if that file doesn't exist yet.
3. **Write the release notes** in `docs/releases/v<version>.md`. The file may
   already hold entries that earlier pull requests added: keep them, and replace
   only the placeholder. Composer is `0.x`, so any release may break users, and the notes
   are the only place they learn what to do (ADR-0072). Read every pull request
   merged since the previous tag (`git log v<previous>..HEAD --oneline`), and
   list each breaking change: what changed, what a user does about it, and
   whether deployed environments must be destroyed and deployed again. Write
   "None." if there are none. CI fails the PR while the placeholder remains.
4. **Sanity-check** the bump is clean and complete. The diff must include
   `pnpm-lock.yaml` — CI installs with `--frozen-lockfile`, so a bump without the
   lockfile fails every CI job at the install step:
   ```bash
   git diff --stat                      # every workspace package.json + pnpm-lock.yaml
   pnpm check:publish-deps              # no workspace:/catalog: leaks, exact internal pins
   ```
5. **Commit** with the release title and dual DCO sign-off, then push and open the PR:
   ```bash
   git add -A
   git commit -m "chore(release): v<version>"
   git push -u origin chore/release-vNEXT
   gh pr create --base main --title "chore(release): v<version>" \
     --body "Release v<version>. Merging this triggers the Publish to npm workflow."
   ```
6. **Hand off.** Tell the maintainer the PR is open and that **merging it** publishes `<version>` to npm under `next` (via OIDC trusted publishing) and cuts a GitHub Release with the notes file followed by GitHub's list of merged pull requests. Users get the release only once a maintainer promotes it to `latest` with a run of the `Publish to npm` workflow that sets `promote-version` (versioning.md § Promote a release to `latest`). Do not merge it yourself unless asked.

## What this skill does NOT do

- **Patches / old minors.** There are no patch releases of older minors
  (versioning.md § pre-1.0). This skill only advances the latest minor.
- **The publish itself.** That is the `Publish to npm` workflow, triggered by the
  merge — never run `pnpm publish` by hand for a normal release.
- **Change notes after the release is published.** The workflow reads the
  notes file only when it first creates the GitHub Release. To correct
  published notes, edit the Release on GitHub and fix the file in a pull
  request, so the two agree.
