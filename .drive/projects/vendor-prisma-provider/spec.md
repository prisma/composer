# Composer owns its Prisma Cloud Alchemy resources

Tracking: TML-4046.

## Purpose

Prisma ships changes to the resources Composer deploys with on its own schedule, without waiting for the Alchemy team to review and release them, and users stop downloading about 150 MB of packages that nothing in Composer calls.

## At a glance

Today Composer imports its Prisma Cloud resources from Alchemy's npm package. After this project it imports the same resources, with the same names, from a private package in this repository:

```ts
// before
import * as Prisma from '@alchemy.run/prisma';
// after
import * as Prisma from '@internal/prisma-provider';
```

Alchemy's engine (the `alchemy` package) and Distilled's API client (`@distilled.cloud/prisma`) stay.

## The design

This is our best effort before building. The purpose is fixed; the mechanism is open to challenge on evidence from the code.

- **The copy is the source of truth.** It starts from the published source of `@alchemy.run/prisma` 2.0.0-beta.87, the version Composer pins. We decide what goes into it. We offer our changes to Alchemy as a courtesy; their answer never changes our copy or holds back a release.
- **It stays close to upstream's source**, so a change can be sent upstream as a patch. File names, structure, comments and code style stay as upstream has them, and unused code inside a copied file stays. This repository's formatter and cast rules therefore do not apply to the copied files.
- **It holds the nine resources Composer uses**, Project, Database, Connection, App, Deployment, EnvironmentVariable, Bucket, BucketAccessKey and CustomDomain, and the files they need at run time: 37 files, about 10,000 lines. `Prisma.Compute`, the website and ORM helpers and the bucket bindings are not copied. The bucket bindings are the only code that uses `@distilled.cloud/aws`.
- **It lives in `packages/1-prisma-cloud/0-lowering/prisma-provider`** and is bundled into `@prisma/composer-prisma-cloud`. Composer keeps publishing the same packages.
- **We take an upstream change only when we want it:** it fixes a bug we share, or a new engine version needs it. `scripts/compare-prisma-provider.mjs` shows what differs between our copy and a published version. The Alchemy upgrade skill says when to run it. It is not a CI check: drift costs us effort when sending a change upstream, and breaks nothing for users.

## Non-goals

- New resources or behaviour. `RoutingUrl` and sending variables with a deployment follow in their own projects.
- Replacing Alchemy's engine or Distilled's client.
- Publishing the copy for others to use.
- Reducing the rest of the install size.

## Requirements

- **Existing deploy state loads unchanged.** Resource type ids, attribute names, and the string that salts the `triggers` fingerprint stay the same. A changed salt would replace every deployment.
- **One deploy registers one copy.** Alchemy finds a provider by its resource type among the providers of that deploy, so Composer's collection must contain only our copy.
- **The published packages install neither `@alchemy.run/prisma` nor `@distilled.cloud/aws`.**
- **Alchemy's licence terms are met.** The copied source is Apache 2.0: the package carries the licence and says where the files came from and that we changed some.

## Done when

- [ ] An app deployed to the real platform with the last release, then redeployed unchanged with the new build, has no resource replaced, created or deleted.
- [ ] That app can also be destroyed with the new build, and `prisma dev` runs it on the local providers.
- [ ] Clean npm installs of the packed `@prisma/composer-prisma-cloud`, and of `prisma` using it, contain neither package and are about 150 MB smaller. Baseline on macOS arm64: 478 MB and 497 MB.
- [ ] The comparison script reports only differences we can explain.
- [ ] A new decision record reverses "Prisma Cloud resources come from the upstream Alchemy provider", and answers its two objections to copying: inherited dependencies and drift. The documents and skill that describe the upstream provider say what is now true.

## References

- ADR-0048 (upstream provider), ADR-0027 and ADR-0028 (packages and layers), ADR-0041 (local providers), ADR-0057 (addresses), ADR-0066 (deploy runs Alchemy in process).
- `docs/design/05-prisma-cloud/alchemy-lowering.md`, `skills-contrib/upgrade-alchemy-effect/SKILL.md`.
