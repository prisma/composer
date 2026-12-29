# @internal/prisma-provider

The Alchemy resources Composer uses to manage Prisma Cloud: Project, Database, Connection, ServiceConnection, App, Deployment, EnvironmentVariable, Bucket, BucketAccessKey, CustomDomain and RoutingUrl.

In Alchemy, a resource declares one thing, such as a database, and its provider creates, updates and deletes it.

The resources here are copied from Alchemy's package [`@alchemy.run/prisma`](https://www.npmjs.com/package/@alchemy.run/prisma), version 2.0.0-beta.88 (commit `2de9f7785a9089e270d93730e3172e7e50094e6c`, `packages/prisma/src`). Composer deploys with this copy, so a bug fix or a new field goes here and ships with the next Composer release. [ADR-0071](../../../../docs/design/90-decisions/ADR-0071-composer-owns-its-prisma-cloud-resources.md) explains why.

ServiceConnection is ours: `ServiceConnection.ts`, and its requests in `internal/ServiceConnections.ts`. It connects one App to a database and fills the App's variables. Connection only makes a database key.

RoutingUrl is not in that release. `RoutingUrl.ts` and the files it uses under `internal/` (`AuthoritativeDns.ts`, `DomainOwnership.ts`, `Hostname.ts`, `PublishesDns.ts`, `RoutingUrl.ts`, `RoutingUrlRequiredRecords.ts`, `Services.ts`, `Switchboard.ts`) are copied from [alchemy-run/alchemy#3529](https://github.com/alchemy-run/alchemy/pull/3529) at commit `689f5ada`, as is the change to CustomDomain's delete that leaves a hostname a RoutingUrl has taken over in place. `compare-prisma-provider.mjs` lists them as only in our copy until a release has them; compare them with that commit instead.

## Changing a resource

**Keep a copied file close to the original.** We offer our changes to Alchemy as patches, and a patch is only readable if nothing else differs. Keep the original names, structure, comments and code style, and leave in the code we do not use. Biome does not check `src/*.ts` or `src/internal/` for this reason. If you add a file of our own there, list it in `biome.jsonc` so that Biome checks it.

**Say that you changed it.** The licence requires it. The first time you change a copied file, start it with a `// Modified by Prisma:` line.

**Never change what deploy state stores.** The state of every deployed app holds each resource's type id, such as `Prisma.App`, and its attribute names. If you rename either, the app's next deploy breaks. It also holds fingerprints made with the strings `alchemy/Prisma.Deployment/triggers/v1` and `alchemy/Prisma.Deployment/variables/v1`, and if you change either string, deployments are replaced. `persisted-state.test.ts` fails if you do any of this. Adding an attribute is safe; add it to the list in that test.

**Check that the API client has the field you need.** The resources call the Management API through `@distilled.cloud/prisma`, which is generated from the API's description. There are two exceptions, which use our own client in `Client.ts`. CustomDomain makes its own requests, and uses Distilled only to list a service's RoutingUrls before a delete. Deployment lists the variables a service receives. If its types lack the field, it needs a release first: Distilled drops a field it does not know from a request. `internal/ServiceConnections.ts` has the requests that could not wait for one, written on Distilled's own `API.make`, so they keep its retries and errors. Delete each one once Distilled can send its fields. An operation the platform marks experimental is under `@distilled.cloud/prisma/unstable/management`.

**If you change what a resource does, check the design docs.** Search `docs/design/05-prisma-cloud/` for the old behaviour.

## Exchanging changes with Alchemy

```sh
node scripts/compare-prisma-provider.mjs                               # what we changed
node scripts/compare-prisma-provider.mjs 2.0.0-beta.88 2.0.0-beta.89   # what they changed between two versions
```

The [upgrade skill](../../../../skills-contrib/upgrade-alchemy-effect/SKILL.md) says which of their changes to take, and how to send them one of ours.

## Tests

`src/__tests__/upstream/` holds Alchemy's tests for these resources, from `packages/integration-tests/test/Prisma` at the same commit; `AuthoritativeDns.test.ts` comes from #3529, with RoutingUrl. #3529's own RoutingUrl tests all run against the live platform and are not copied. Keep them close to the originals too, and mark the ones you change. The other tests are ours.

`@internal/prisma-provider/testing` runs a deploy in memory against a fake Management API. The packages that build on this one use it too.

## Why there are two `Providers` classes

Alchemy groups providers into collections, and a deploy registers the collections it needs. Deploys register `Providers` from `@internal/lowering`, which holds the providers in this package. The `Providers` class here is needed only because the copied files refer to it in their types, and only tests register it.

## Licence

Apache License 2.0. [LICENSE](LICENSE) and [NOTICE](NOTICE) are Alchemy's; copyright 2026 Functionless Corp.
