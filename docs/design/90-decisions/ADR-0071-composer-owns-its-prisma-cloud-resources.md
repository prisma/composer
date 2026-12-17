# ADR-0071: Composer owns its Prisma Cloud resources, copied from Alchemy's provider

Amended 2026-12-15: the copy now also holds `Prisma.RoutingUrl`, copied from [alchemy-run/alchemy#3529](https://github.com/alchemy-run/alchemy/pull/3529) before Alchemy releases it, and a public URL with a named hostname lowers to it. Deploys no longer create custom domains through the old endpoints. CustomDomain stays in the copy so that apps deployed before can move, and its delete now uses `@distilled.cloud/prisma` to list the service's RoutingUrls.

## Decision

Composer deploys with its own copy of the Alchemy resources that manage Prisma Cloud. When one of them needs a new field or a bug fix, we make the change in this repository and ship it in the next Composer release.

```ts
// before: Alchemy's npm package
import * as Prisma from '@alchemy.run/prisma';

// after: a private package in this repository
import * as Prisma from '@internal/prisma-provider';
```

[Alchemy](https://github.com/alchemy-run/alchemy) is the engine Composer deploys with. In Alchemy, a *resource* declares one piece of infrastructure, such as a database, and its *provider* creates, updates and deletes it by calling a cloud's API. Alchemy publishes a package of resources for Prisma Cloud, `@alchemy.run/prisma`, and Composer used to depend on it.

The engine is still Alchemy's. All the resources except CustomDomain still call Prisma's Management API through `@distilled.cloud/prisma`, a client the Alchemy team generates from the API's published description. CustomDomain makes its own HTTP requests, except the one list of RoutingUrls its delete makes. Deployment makes one request of its own, which lists the variables a service receives.

This reverses the main decision of [ADR-0048](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md). Its decisions about how Composer uses the resources still hold.

## Reasoning

### The resources have to change when our platform changes

Most resources in Alchemy describe someone else's cloud. These describe ours, so we are the ones who need them to change, and we usually need it soon. While they lived in Alchemy's package, each change waited for the Alchemy team to review and release it.

Custom domains show the cost. The platform is replacing the endpoints that set up a custom domain, and the Alchemy resource for the new ones ([alchemy-run/alchemy#3529](https://github.com/alchemy-run/alchemy/pull/3529)) has been open since 2026-11-20. Until Composer can ship that resource, deploys call the old endpoints and the platform cannot remove them.

This is why we make an exception to ["Don't reinvent the wheel"](../01-principles/guiding-principles.md#dont-reinvent-the-wheel), which says to use Alchemy for provisioning. We would not copy the engine, or the resources for any other cloud, because neither has to follow our platform.

### Users were installing 149 MB that nothing used

`@alchemy.run/prisma` depends on `@distilled.cloud/aws`, a client for all of AWS. The package uses that client for one feature, which gives a deployed app access to a bucket. Composer gives apps that access in its own way, so it never used the feature, and we did not copy it.

### The copy will drift from Alchemy's, and that is acceptable

ADR-0048 rejected copying the resources partly because the copy would drift. It will. But Composer only ever runs its own copy, so a difference cannot break a user's deploy. What drift costs is our own effort, when we send a change to Alchemy or take one from them.

We limit that effort by keeping the copied files close to the originals: the same names, structure and code style, with unused code left in place. The only differences are then the ones we made on purpose, so we can offer them to Alchemy as patches. A Composer release does not wait for their answer.

We take a change from Alchemy when it fixes a bug our copy also has, or when a new version of the engine or the client needs it.

### Apps that are already deployed see no difference

Composer's deploy state records three things about the resources of every deployed app, and the copy had to keep each of them:

- **The type of each resource**, such as `Prisma.App`. Under another type, Composer would not recognise the resource.
- **The names of its attributes**, such as `appId`. A value stored under an old name would be lost.
- **A fingerprint of the values that cause a deployment to be replaced.** If we computed it differently, every deployment would be replaced.

A test fails if any of the three changes.

A resource we add for something the Management API manages gets a `Prisma.` type too, whether or not Alchemy has one. If Alchemy later publishes the same type with a different shape, ours stays as it is, because our users' state holds our shape. Resources that only Composer knows about, such as a generated key, keep the types they already had, which start with `PrismaCloud.` or, for ORM migrations, `PrismaOrm.`.

## Consequences

- A change to a Prisma Cloud resource is reviewed and released with Composer.
- Upgrading `alchemy` or `@distilled.cloud/prisma` can require edits to the copy, which Alchemy used to make for us.
- A bug fixed in Alchemy's package stays in our copy until someone copies the fix.
- We can still wait for the Alchemy team in one way. A resource that uses `@distilled.cloud/prisma` can use a new Management API field only once that client has been released with it.
- The copied source is under Apache 2.0. The package carries Alchemy's licence and notice, and each file we change says so in its first line.

## Alternatives considered

- **Keep the dependency and wait for each release.** This is the least code for us, and leaves platform changes waiting on a schedule we do not control.
- **Remove the AWS client from Alchemy's package.** We proposed it in [alchemy-run/alchemy#2942](https://github.com/alchemy-run/alchemy/pull/2942), and the Alchemy team is extracting the S3 client into its own package instead. Either would shrink the install, and neither would shorten the wait.
- **Mirror Alchemy's package exactly.** We could not add anything before Alchemy released it, so the wait would remain.
- **Let the copy diverge freely.** We would gain a code style closer to ours, and lose the ability to exchange patches with Alchemy.
- **Report differences in CI.** There would always be some, so the report would soon be ignored. `scripts/compare-prisma-provider.mjs` shows the differences when someone needs them.
