# Plan

**Spec:** [spec.md](spec.md). **Design:** [design.md](design.md), strong guidance and open to challenge on evidence.

The first goal is to stop using branch overrides, because the platform will stop accepting them. Working with custom variable groups comes second. Each goal is one slice and one pull request.

## Already done

Composer identifies itself on every Management API call, and no longer writes a placeholder `DATABASE_URL` ([prisma/composer#449](https://github.com/prisma/composer/pull/449)).

## Slice 1: Composer stops using branch overrides

**Status:** merged, in [prisma/composer#523](https://github.com/prisma/composer/pull/523). Not yet released.

**What changes**

- Composer sends the variables it sets for a service with that service's deployment. This covers the `COMPOSER_` variables and the template variables. It stores nothing on the branch or in the `production` group.
- It removes a variable it set before once the app no longer uses it.
- It refuses, before changing any resource, to set more than 50 variables on one service.
- On the first deploy, it replaces each service's deployment once, and then deletes the variables it had stored on the branch.
- It no longer refuses to deploy when the user, or Prisma Cloud itself, has set a template variable's name on the branch. Two similar checks stay: an app may not declare a platform variable that Prisma Cloud manages, and a variable that Composer's old marker shows it wrote does not count as set by the user.
- The check for clashes between old and new variable names (`env-key-clash.ts`) goes, with its section in the deploy guide. The guide gains a line for apps from before 0.35.0 (see [deferred.md](deferred.md)).
- The message for a missing variable no longer suggests `--branch`, and neither do the guides. Commands that delete an old variable keep `--branch`, because existing overrides still apply. The skill drops its two statements about the refusals that go.
- `scripts/e2e-first-deploy.ts`, which CI uses to set variables on a test environment, stops writing overrides.
- `prisma dev` gives a service that runs its artifact its variables with its local deployment.

**Build order**

1. The deployment resource accepts variables, replaces a deployment when they change, sends removals for names that are still stored, and records the names it set (`prisma-provider/src/Deployment.ts`, `Client.ts`).
2. Old variables stop waiting for old deployments to stop (`lowering/src/state/legacy-resources.ts`).
3. The list of names, worked out from the deploy state before Alchemy plans.
4. Services written with `compute()` use it, on the platform and in `prisma dev`, with the check for 50 variables (`descriptors/compute.ts`, `deployment-edge.ts`, `local-target/src/compute.ts`).
5. Template Services use it, on the platform and in `prisma dev`, with the link to database migrations (`descriptors/project-rows.ts`, `descriptors/template-variables.ts`).
6. The changes to the checks before a deploy (`preflight.ts`).
7. Guides, the skill, the glossary, the decision records listed in the design, and `scripts/e2e-first-deploy.ts`.

The provider for stored variables stays registered, although nothing on the platform creates one any more. Composer needs it to delete the old ones, and `prisma dev` still uses it.

It stays one pull request, because moving only some of the variables would leave Composer still writing overrides.

**Tests that decide whether it works**

- A deploy makes no request that stores a variable on the branch or in a group.
- Deploying twice with no change creates no second deployment.
- Dropping a dependency replaces the service once and removes its variables. The next unchanged deploy replaces nothing.
- A deployment is created and then fails to start, and the user drops the dependency. The next deploy removes its variables.
- After Composer removes a template variable, a variable the user creates on the service with the same name survives a later deploy that replaces the service.
- A variable on the branch that has the same name as one Composer used to set causes no removal.
- Moving from template Services to `compute()` in the upgrade deploy, with `API_URL` now declared and only Composer's old one on the branch, is refused.
- Upgrading from 0.44.0 replaces each deployment once and deletes the old variables, including when an old deployment is slow to stop and when the upgrade is interrupted.
- Every service has the list entry in the deploy state.
- A template Service's new deployment is not created until its database's migration has finished.
- A service with more than 50 variables is refused before any resource changes.
- `prisma dev` works with one service that runs its artifact and one that runs a development server.

**Manual QA on the real platform**

- A fresh deploy to production and to a preview.
- An upgrade of an app deployed with 0.44.0, one written with `compute()` and one with template Services, on production and on a preview. Every service keeps answering, and none of Composer's variables are left on the branch. One service holds a connection open during the upgrade.
- A deploy of each upgraded app with 0.44.0 again. It stops, and the services keep answering.

**Can merge when** the platform accepts service variables in every workspace ([prisma/pdp-control-plane#6562](https://github.com/prisma/pdp-control-plane/pull/6562)). Every merge to `main` publishes a dev build, and its deploys would be refused in most workspaces before then. Build and QA can finish first, in a workspace with early access. CI deploys to the real platform on every pull request, so its workspace needs early access too, or slice 1's checks fail until the platform change merges.

**Replaces** the draft [prisma/composer#451](https://github.com/prisma/composer/pull/451), whose tests and code are reused where they still fit.

## Slice 2: Composer works with custom variable groups

**Status:** built, and checked on the real platform. It is on top of the branch of slice 1, because both change the same deploy check. The two ship together, so neither waits for long on the other.

**What changes**

- Before a deploy, Composer asks the platform which variables the branch receives, and checks the app's required variables against that.
- The message for a missing variable names the branch's group. The command for a custom group is written and switched off until the CLI has released `prisma project variable add`; until then the message points to Console.
- `@prisma/management-api-sdk` is raised to a version that has the new routes.
- A changed value in that group redeploys the services that read it.
- The guide shows how to give one environment its own values with a custom group.

**Tests that decide whether it works**

- Variables are reported correctly as set or missing on a branch that receives `production`, `preview` and a custom group.
- The deploy stops with a clear message when the platform cannot answer. It does not fall back to the old lookup.
- A variable that Composer itself left on the branch still does not count as set by the user.

**Manual QA on the real platform**

- A deploy to a branch with a custom group, with a required variable first missing and then set.
- A change to that variable, followed by a deploy.

**Can merge when** slice 1 can, after [prisma/pdp-control-plane#6562](https://github.com/prisma/pdp-control-plane/pull/6562). The routes the check reads are in production, but until that pull request merges, creating a custom group needs early access, and the guide, which every merge to `main` publishes, describes it as open to everyone.

**Replaces** the draft [prisma/composer#450](https://github.com/prisma/composer/pull/450).

## Every slice

- `/drive-code-review` without the walkthrough, on the commit that will merge, with its findings fixed.
- Its own updates to this plan, the decision records, the glossary and the guides.

## Release

0.45.0, with both slices, and no release between them. With only slice 1, the message for a missing variable on a branch with a custom group would suggest the `preview` group, which that branch does not receive. The release starts the platform's three-month notice for branch overrides.

**Before the release**, both messages for a missing variable on a branch with a custom group print `prisma project variable add 'NAME=<value>' --project '<id>' --group '<name>'`: the error for a variable a service needs, and the list of the others. Without it, the list does not say which group the branch receives or where to set the variable, and losing an optional variable is the likeliest mistake after creating a group. This waits for the CLI to release the command ([prisma/prisma-cli#395](https://github.com/prisma/prisma-cli/pull/395)).

- [ ] Check the released command's flags against `customGroupCommand` in `packages/1-prisma-cloud/1-extensions/target/src/preflight.ts`, then set `CLI_WRITES_CUSTOM_GROUPS` there to `true`.
- [ ] Update the three tests that expect no command, and the guide, the skill, the decision record on platform variables and `deploy-cli.md`, which say that the CLI has none.

## For Ty

- Ask him for early access for the workspace CI deploys to and the one used for manual QA.
- Ask him to stop counting removals toward the limit of 50 entries in one deployment request.
- Tell him that Composer checks only the branch's variables before a deploy, not each service's as his spec asks, because a value set on one service would be missing on every new branch.

## Close-out

- [ ] Check every "Done when" condition in the spec.
- [ ] Close the drafts #450 and #451, and [prisma/composer#441](https://github.com/prisma/composer/pull/441) with Ty. The part of #441 we use has already merged.
- [ ] Delete `.drive/projects/variable-groups-compat/`. Each slice has already landed its docs.
