# ADR-0048: Prisma Cloud resources come from the upstream Alchemy provider

Superseded in part by [ADR-0071](ADR-0071-composer-owns-its-prisma-cloud-resources.md): Composer now deploys with its own copy of Alchemy's Prisma Cloud resources, so this record's main decision, and its rejection of copying them, no longer hold. How Composer uses the resources is unchanged, and where this record describes what "upstream" does, read it as describing the copy.

The "Namespaces" consequence below is out of date. We can now add `Prisma.*` resources ourselves, and Composer's other resources are named `PrismaCloud.*` (and `PrismaOrm.Migration`), not `PrismaComposer.*`.

Amended by [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md): resource IDs are the node's full address for its main resource and the address plus `.` and a role for its other pieces (`shop.web`, `shop.web.deployment`), not `${id}-svc` and `${id}-deploy`. Each declares its previous ID with `renamedFrom`.

Amended 2026-10-30: from Alchemy 2.0.0-beta.84 the provider is its own package, `@alchemy.run/prisma`, versioned in lockstep with `alchemy`; before that it was the `alchemy/Prisma` module of the `alchemy` package. Only `@prisma/composer-prisma-cloud` and the Prisma Cloud internals it bundles depend on it; `@prisma/composer` and `@prisma/composer-cli` depend on `alchemy` alone. The move kept every resource type id (`Prisma.*`), so deploy state carries over unchanged. The decision below is unchanged.

Amended 2026-11-20: a compute service's published `url` is its App's `appEndpointDomain`, not its Deployment's: the Deployment is updated on every deploy, so its domain is unknown while planning, and every consumer's deployment, whose `triggers` hold the url, would be replaced on every deploy. A consumer's deployment waits for its producers' promotion through the deployment's `app` prop, which also carries every output of the nodes it depends on (a compute producer's `serviceId` resolves only after its promotion), never through `triggers`, so an unchanged consumer is reused.

Amended 2026-12-24: a deploy never replaces a database because of its region. Upstream's Database plans a replacement when the declared region differs from the live one, which deletes the data. In our copy the Database refuses another explicit region while planning, as the App does, and `region: 'inherit'` decides only where a new database is created. A database that no longer exists on the platform is created again in place.

A replacement can also find the row it replaces, by its `logicalId`, and the engine would then delete that row as the old one. Two things prevent it. The providers of Database and Bucket remember which rows a deploy treats as live, and their `delete` keeps those; Database also keeps an older database in the same project. This holds for a deploy with any state store, except for nested replacements that delete the old row first, which Composer never plans. In addition, the hosted state store turns an unfinished replacement of a database into a row of the one live database (`state/live-database-row.ts`). A state layer from elsewhere, which [ADR-0011](ADR-0011-targets-supply-the-deploy-state-layer.md) allows, doesn't get that second part. There, a destroy that finds an unfinished replacement deletes the older database too. The other difference shows for a database from before `logicalId`s whose replacement was never created: the hosted store goes back to the old database, while with another store the deploy creates a new, empty one and keeps the old one with a warning.

In our copy, `region: 'inherit'` creates a database in `us-east-1` when the project has no region and no default database, which is where the platform creates a service of such a project. Upstream fails there. When a database or service of that project is in another region, our create fails too, because a wrong region is permanent. A lost database is created again in the region it had. In a project without a region the deploy preflight can stop first, because it can't read the state and takes a lost database for a new one.

How a service's variables reach its deployment follows [ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md): they are the Deployment's `variables`, sent when it is created and stored on the service. No `EnvironmentVariable` is declared for a deploy to Prisma Cloud. Its provider stays registered, because it deletes the variables that earlier releases stored, and `prisma dev` uses the resource for a service that runs a dev server.

## Decision

Composer does not implement Alchemy resources for Prisma Cloud's Management API. It composes the official upstream Prisma provider's (`@alchemy.run/prisma`, formerly `alchemy/Prisma`) resources and providers, and defines its own resources only where the upstream provider has no support yet (buckets, whose routes upstream deferred) or where no Management API exists behind them (local mechanisms like migration steps).

The live wiring is composition, not implementation:

```ts
// lowering/src/providers.ts — deploys run on upstream's providers
Layer.mergeAll(
  Prisma.ProjectProvider(),
  Prisma.DatabaseProvider(),
  Prisma.ConnectionProvider(),
  Prisma.AppProvider(),
  Prisma.DeploymentProvider(),
  Prisma.EnvironmentVariableProvider(),
),
// + Composer's own resources: Bucket, BucketKey, ServiceKey,
//   GeneratedParam, S3Credentials, OrmMigration, PgWarm
```

and a lowered compute service is upstream resources wired by Composer's descriptors:

```ts
const app = Prisma.App(`${id}-svc`, { project, regionId, branchId });
const deployment = Prisma.Deployment(`${id}-deploy`, {
  app: appAfter(app, waits),               // see "The ordering edge" below
  variables,                               // what Composer sets for this service
  artifactPath,                            // Composer's own tar.gz — never built by Alchemy
  start: true,
  promote: true,
});
```

Local dev keeps the shape ADR-0041 defined: the local target binds the same upstream resource *classes* to Composer's emulator providers at the `LowerOptions.providers` seam. Upstream's built-in dev mode (its providers register live and local variants and the engine picks by run mode) is never mounted; Composer swaps the whole layer.

Why hand Composer's most platform-critical surface to an external package: the provider tracks the Management API at its source, and its deploy lifecycle is stronger than what it replaced — failed deployments are cleaned up rather than leaked, terminal statuses fail fast instead of polling to timeout, and the stable endpoint is read by observing the App after promote rather than trusting the promote response.

## The compute family binds the low-level resources, not `Prisma.Compute`

Upstream offers two shapes for compute: a composite `Prisma.Compute` that owns app, environment, and deployment in one resource, and the low-level `App` / `Deployment` / `EnvironmentVariable`. Composer uses the low-level resources. The deciding constraint is a cycle:

Every service's environment includes `COMPOSER_<ADDRESS>_ORIGIN` — the service's *own* platform-assigned endpoint domain (ADR-0039). A composite resource that owns both the variables and the app makes that variable an input of the very resource that produces the domain: a self-edge the planner rejects. Split, the wiring is legal: the App exists first and hands out `appEndpointDomain`, and the Deployment, which comes after it, carries the variable.

Two supporting reasons:

- `Compute` owns variables stored on the branch through an internal ownership map, and refuses ones in its scope that the map does not hold. Composer stores none there.
- `Compute` carries build, framework detection, and bundling. Its `artifactPath` prop bypasses them, but a bypass is a prop value; `Prisma.Deployment` has **no build path at all**, which is ADR-0005's guarantee in structural form.

What the low-level resources cost: `Compute`'s preview/stable health checks and automatic rollback are not inherited, and deployment reuse must be handled by Composer (next two sections).

## The ordering edge rides the `app` prop

A service's deployment is created only after the services it calls are live and the databases it reads are migrated. Upstream's `Deployment` has no prop for such a wait, so Composer builds the edge into the `app` prop: an Output over the app id *and* everything the deployment waits for, resolving to the app id (`lowering/src/compute/deployment-edge.ts`). Alchemy derives its graph from the resource references inside prop values, so everything waited for is scheduled first. The resources whose values the service's variables hold need no such edge, because the deployment reads those values itself.

The edge must not ride `artifactPath`. Upstream's diff reads `{portMapping, skipCodeUpload, artifactPath, artifactContentType}` as one block and offers no opinion when any member is unresolved — and a migration, which runs on every deploy, is always unresolved at plan time. The consequence of getting this wrong is severe and quiet: the artifact comparison never runs, the engine falls back to a plain update, and the reconcile keeps the running deployment while recording the new artifact's fingerprint as deployed — a code change silently never ships, and every later deploy agrees it already did. The `app` prop sits outside that block and tolerates being unresolved. `compute/__tests__/deployment-edge.test.ts` drives upstream's real diff and real Output machinery and fails if the edge ever moves back.

## A deployment is replaced when its environment changes

The platform gives a deployment its variables when it creates it, and upstream reuses a deployment whose artifact is unchanged, so a changed value on its own, such as a rotated password, would never reach the running app. Two props of the Deployment close this:

- **`variables`** holds what Composer sets for the service. The provider records a salted fingerprint of the values when it creates the deployment, and replaces the deployment when the fingerprint differs or is missing, because the platform accepts service variables only at create.
- **`triggers`** holds a `<name>:updatedAt` member for each platform variable the service's input names. Composer never reads such a value, so it uses the time the variable was last changed, read at preflight.

A value that cannot be resolved at plan time, because its producing resource is itself changing in the same deploy, replaces the deployment conservatively. The provider compares the actual values, so one re-issued under a stable resource identity (a connection rotated in place, a re-minted service key) replaces it too. A service's input document is not a variable: it travels in the artifact ([ADR-0065](ADR-0065-a-compute-services-input-document-travels-in-its-artifact.md)), so a changed document changes the artifact and replaces the deployment that way.

The fingerprint is a salted hash. The values themselves also reach the deploy state, in plain text: Alchemy stores a resource's props as given, `Redacted` ones included.

## Consequences

- **Namespaces.** The `Prisma.*` resource type-id namespace and the `'Prisma'` collection tag belong to upstream. Composer's collection tag is `'PrismaComposer'` and its own resources are `PrismaComposer.*`. Rows persisted under retired Composer type-ids are rewritten on read by the hosted state store (`state/legacy-resources.ts`): ids, attribute shapes, and the retirement of the `DATABASE_URL` claim rows that earlier versions tracked as resources (see "Claim both names with a placeholder" under Alternatives considered). The module is the durable compatibility boundary for state written by earlier Composer versions. Scope: "legacy" here means rows already INSIDE the platform state API (ADR-0045), written under retired type-ids or shapes. The older generation — the retired SQL `prisma-composer-state` stores — stays under ADR-0045's own rule: never read, cleaned up by destroy or Branch deletion. The two rules govern different stores and do not overlap.
- **Branch-stage databases carry generated physical names.** Upstream refuses an explicit name combined with branch attachment at create — and it is right to: the Management API creates the database and attaches the branch in separate transactions with no idempotency key, so a lost response is indistinguishable from a foreign database. Attaching after create does not survive either: upstream's reconcile detaches a branch its props don't declare. So branch stages attach at create and take the generated name; production keeps explicit names.
- **The platform's `DATABASE_URL` is left alone.** Prisma Cloud no longer writes `DATABASE_URL`/`DATABASE_URL_POOLED` for a new project. Until December 2026 the Management API wrote them, marked system-managed, when it created a project with a database or a database as the project's default, and older projects keep those rows; upstream refuses to manage system-managed variables. Composer creates projects without a database and never creates a default one, so a Composer project never had either. Composer never creates, overwrites, updates, deletes, or tracks either variable on the project. A template app's database entry named `database` gives its Services both names as service variables, which the platform uses before the project's ([ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md)). The guarantee that apps read configuration through the framework is held at the authoring end: `variable()` and `variable.secret()` reject the reserved names (`variable-name.ts`), and every variable Composer sets for an app written in code is `COMPOSER_`-prefixed. The Services of a template app also receive variables named after its entries' keys, such as `API_URL`, `DATABASE_URL` and `UPLOADS_BUCKET`. An app that reads `process.env.DATABASE_URL` directly sees whatever the platform, the user, or a template database keyed `database` put there.
- **Auth never touches Alchemy's profile store.** Alchemy's own credential flow prompts on a TTY and hard-fails non-interactive; Composer runs alchemy as a subprocess with piped stdio. Composer provides `PrismaEnvironment` directly from `PRISMA_SERVICE_TOKEN`, with one base-URL resolver shared between upstream's providers and Composer's own SDK client so both always target the same host.
- **A known weakness is inherited:** upstream retries a conflicting App delete for only a few seconds, where Composer's own resource waited out deployment drain for minutes. Slow drains can fail a destroy and need a re-run.

## Alternatives considered

- **Keep Composer's own resources.** Six Management API wrappers whose drift Composer pays for alone, with a weaker deploy lifecycle than upstream's.
- **The composite `Prisma.Compute`.** Rejected for the self-edge, the environment-ownership map, and ADR-0005 (above).
- **Vendor the provider's source into Composer.** Mechanically possible; inherits its dependencies and permanent drift. Kept only as a fallback if a future alchemy upgrade proves unshippable.
- **Adopt upstream's built-in dev mode instead of the local target.** Would replace a whole-layer seam that already works with per-provider substitution, and tie local-dev iteration to an external release cadence.
- **Replace the deployment on every deploy** (the pre-adoption behavior). Ships every change by brute force but gives up upstream's reuse entirely; superseded first by the Composer-side fingerprint, then by `Deployment.triggers`.
- **Store each value with an `EnvironmentVariable` on the branch, make the deployment wait for every one through `app`, and repeat the values as `triggers`.** Every service on the branch received every value, and each preview needed a branch override.
- **Claim both names with a placeholder.** Earlier versions wrote `"-"` under `DATABASE_URL` and `DATABASE_URL_POOLED`, in the production and preview classes at project level, so the platform could not put a live credential there. The first versions did it through tracked `EnvironmentVariable` resources, so the rows were in deploy state; later versions did it with create-only calls outside deploy state. Both rested on the belief that the platform fills in a missing `DATABASE_URL` on the first Compute deploy from any ready database in the project. The platform does not do that, so on a Composer project the rows protected nothing. Rows already written stay on existing projects. State entries from the tracked form are dropped on read by `state/legacy-resources.ts`, with no call to the platform.
- **Hash environment values Composer-side.** A bare hash of a secret in a plaintext path or state row is an offline-guessing target; rejected. The interim Composer-side fingerprint therefore hashed only material that was non-secret by construction (accepting the re-issued-value narrowing above); upstream's `triggers` stores a salted fingerprint in alchemy's own state instead. That avoids the bare hash, but not the secret itself, which alchemy also writes there with the resource's props.

## References

- ADR-0005 (the framework never builds or bundles user code), ADR-0034 (hosted deploy state), ADR-0039 (a service's origin is a target-resolved property), ADR-0041 (local dev runs the deploy pipeline against local providers).
- The provider: the `alchemy/Prisma` module of the `alchemy` package, 2.0.0-beta.74 or later (buckets and `Deployment.triggers` first ship there). From 2.0.0-beta.84 it is the separate `@alchemy.run/prisma` package, with the same resources.
- `docs/design/05-prisma-cloud/alchemy-lowering.md` — the current resource-by-resource lowering map.
- `docs/guides/deploying.md` — operator-facing upgrade notes (one-time deployment reship, branch-database renames, leftover placeholder rows).
