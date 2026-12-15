# ADR-0071: Composer owns its Prisma Cloud resources, copied from Alchemy's provider

## Decision

Composer deploys with its own copy of the Alchemy resources that manage Prisma Cloud. The copy is the source of truth for Composer: we add a field, a resource or a bug fix there and ship it in the next Composer release.

```ts
// before: Alchemy's npm package
import * as Prisma from '@alchemy.run/prisma';

// after: a private package in this repository
import * as Prisma from '@internal/prisma-provider';

const app = yield* Prisma.App('shop.web', { project, displayName: 'shop.web', regionId });
```

[Alchemy](https://github.com/alchemy-run/alchemy) is the deploy engine Composer lowers an app to. In Alchemy, a *resource* is a declared piece of infrastructure, and its *provider* is the code that creates, updates and deletes it by calling a cloud's API. Alchemy publishes the resources for Prisma Cloud as `@alchemy.run/prisma`, and Composer used to depend on that package.

Only those resources changed owner. Composer still depends on the engine (`alchemy`) and on `@distilled.cloud/prisma`, the client for Prisma's Management API that the resources call. Distilled, another project of the Alchemy team, generates that client from the API's published description.

This supersedes the main decision of [ADR-0048](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md), that the resources come from Alchemy's package. The rest of that record still holds: which resources a compute service lowers to, how a deployment waits for its environment variables through its `app` prop, and how `triggers` decides when a deployment is replaced.

## Reasoning

**Our changes waited for another team.** The resources call Prisma's own API, so they change when our platform changes. Each change had to be reviewed and released by the Alchemy team before a Composer user could have it, and their schedule is rightly their own. The resource for custom hostnames shows the cost. The platform is replacing its custom domain routes with a RoutingUrl, and the resource for it ([alchemy-run/alchemy#3529](https://github.com/alchemy-run/alchemy/pull/3529)) has been open since 2026-11-20. Until Composer can ship that resource, its users still deploy through the old routes, and the platform cannot remove them.

**Users downloaded 149 MB that nothing used.** `@alchemy.run/prisma` depends on `@distilled.cloud/aws`, a client for all of AWS, which takes 149 MB of an install of about 480 MB. Only the package's bucket bindings use it. A *binding* is the client a deployed app uses to reach a resource, and Composer has its own, so it never calls Alchemy's.

ADR-0048 rejected copying because a copy "inherits its dependencies and permanent drift". Both points have an answer:

- **Dependencies.** We copied only the files Composer needs: nine resources (Project, Database, Connection, App, Deployment, EnvironmentVariable, Bucket, BucketAccessKey and CustomDomain) and the files they use. None of them needs the AWS client. `Prisma.Compute`, the bucket bindings, and the website and ORM helpers are not copied.
- **Drift.** The copy will differ from Alchemy's package more over time, and we accept that. Composer runs only its own copy, so a difference breaks nothing for a user. Its cost is ours: the further the two move apart, the more work it is to send a change to Alchemy or to take one from them.

**The copy stays close to Alchemy's source.** It keeps their file names, structure and code style, and unused code inside a copied file stays. So the difference between the two is only what we changed on purpose, and one of our changes can be sent to Alchemy as a patch. We offer our changes; whether they are accepted does not hold back a Composer release. `scripts/compare-prisma-provider.mjs` shows the difference from any published version.

**We take a change from Alchemy for one of two reasons**: it fixes a bug we share, or a new version of the engine or of Distilled's client needs it. Otherwise we leave it.

**Existing environments see no change.** Deploy state records each resource under its type id, such as `Prisma.App`, with its attributes by name, and records a fingerprint of a deployment's `triggers` made with a fixed string, the *salt*. The copy keeps the type ids, the attribute names and the salt. A test fails when one of them changes, because a changed type id or attribute name breaks existing state, and a changed salt replaces every deployment.

**A resource for something the Management API manages is `Prisma.<Entity>`, whoever wrote it.** A resource we add ourselves before Alchemy has one follows this too, so the RoutingUrl resource is `Prisma.RoutingUrl`. A resource with no Management API behind it is `PrismaCloud.<Name>`, such as `PrismaCloud.ServiceKey`, a generated key. The one exception is the resource that runs a Prisma ORM migration, `PrismaOrm.Migration`. Ids that start with `PrismaComposer.` belong to resources Composer has retired; the state store rewrites them on read, so a new resource never takes one. If Alchemy later publishes a resource with the same type id and other attributes, ours does not change: our users' deploy state holds our shape, and they never run Alchemy's.

**This is an exception to a guiding principle.** ["Don't reinvent the wheel"](../01-principles/guiding-principles.md#dont-reinvent-the-wheel) says to use Alchemy for provisioning and not build our own. That still holds for the engine: planning, ordering, state and the resource lifecycle stay Alchemy's. The resources are different because they call our own platform's API and have to change when it does, so as long as they come from Alchemy's package, each of our platform's changes waits for another team's release. This is not a reason to copy the engine or another cloud's resources.

## Consequences

- A change to a Prisma Cloud resource is a change to this repository, reviewed and released with Composer.
- Composer's packages install neither `@alchemy.run/prisma` nor `@distilled.cloud/aws`.
- An upgrade of `alchemy` or of `@distilled.cloud/prisma` can now need edits to the copy that Alchemy used to make for us. For example, Distilled moved operations the platform marks as experimental to a separate import path, and Alchemy's 2.0.0-beta.88 changed its provider to match. We make such edits ourselves when we upgrade.
- We fix bugs in these resources ourselves. A fix made in Alchemy's package reaches Composer only when someone looks for it and copies it.
- Distilled's releases still decide when a new Management API field is available to the resources. This decision removes one wait, not both.
- The copied source is licensed under Apache 2.0. The package carries Alchemy's licence and notice, and each file we changed says so in its first line.

## Alternatives considered

- **Keep the dependency and wait for each release.** This needs the least code from us. Every platform change that reaches users through a resource would keep waiting for a review and a release we do not control.
- **Remove the AWS client in Alchemy's package.** We proposed it ([alchemy-run/alchemy#2942](https://github.com/alchemy-run/alchemy/pull/2942)). It was not accepted as proposed: the Alchemy team chose to extract the S3 client into a package of its own. That would shrink the install, but leaves the wait for reviews and releases as it is.
- **An exact mirror that takes every change Alchemy makes.** The copy would never drift, but it could not carry a change Alchemy has not released, which is what we need it for.
- **Our own code, free to diverge.** We would lose the ability to send our changes to Alchemy as patches and to take their fixes, and gain only a code style closer to ours.
- **A CI check that reports drift.** Drift is accepted, so a check that fails on it would be wrong, and one that only reports it would always have something to report and would soon be ignored. The comparison is a script, run when upgrading or when preparing a patch.

## Related

- [ADR-0048](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md): which resources Composer binds and how, still current; its source for them, superseded here.
- [ADR-0028](ADR-0028-numbered-domains-and-layers-enforced-by-dependency-cruiser.md): where the package sits in the layering.
- [ADR-0041](ADR-0041-local-dev-runs-the-deploy-pipeline-against-local-providers.md): `prisma dev` binds the same resource classes to local providers.
- [alchemy-lowering.md](../05-prisma-cloud/alchemy-lowering.md): the resources and what each one lowers from.
- [The package's README](../../../packages/1-prisma-cloud/0-lowering/prisma-provider/README.md): how to change the copy and compare it with Alchemy's.
