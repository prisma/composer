# ADR-0022: Data deps carry a Prisma ORM contract; deploys run the ORM's migrate to the database's ref

Amended 2026-12-02: Prisma ORM 8.0.0-rc.26 computes every contract hash in a new way, once, and its upgrade instructions sign every existing database with `prisma db sign --no-advance-ref` in the deploy of the release that upgrades. A Composer deploy still never runs `db sign`: signing writes a signature without moving the schema, so it is only correct for a database that is already at the contract, which only the person upgrading knows. Composer's upgrade notes ([deploying guide](../../guides/deploying.md#upgrading-to-prisma-orms-new-contract-hashes)) have the user sign each existing database by hand once, as the auth module's 0.34.0 upgrade did. A database that is not signed fails its deploy with the ORM's `MIGRATION.SIGNATURE_NOT_IN_GRAPH` and keeps its running services. The ORM also renamed the marker to the contract signature; this record's "marker" means the signature. Amended 2026-12-03: Prisma ORM 8.0.0-rc.26 signed a database that a deploy created, migrating to a ref, with the profile hash of the capabilities its contract required before the upgrade; 8.0.0-rc.27, which the Composer release after 0.41.0 uses, fixes this. A database a deploy created on Composer 0.41.0 is re-signed by hand once, as the same guide describes; Composer still never signs.

Amended 2026-12-06 by [ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md): "a deploy only migrates" governs the ORM node. A `raw-postgres` database's `migrate` command, in a template (`prismaPostgres({ migrate })`) or in code (`rawPostgres({ name, migrate, module })`), runs whatever its author wrote, `db push` included; Composer does not check it. Its waits follow this record's rule: only the Services that consume the database wait for it. In code a packaged Module can carry such a command, which then runs on the machine of every app that deploys it; no recorded decision yet says what a Module may run at deploy.

## Decision

A second data primitive joins bare `postgres()`: `postgres`, a Prisma-ORM-typed Postgres resource and dependency, shipped in `@prisma/composer-prisma-cloud` behind its own subpath entry (`@prisma/composer-prisma-cloud/orm`). **Prisma ORM** is Prisma's schema-and-migration engine; its unit is a **contract** — a deterministic, hashable description of a database schema, emitted as `contract.json` (data) and `contract.d.ts` (types).

The same `postgres` factory serves both ends of a data edge — a resource to provision, and a dependency that resolves to a typed client:

```ts
// contract.ts — wrap Prisma ORM's emitted artifact into the framework's kind.
// contract.json is pure data; Contract is its emitted, branded type. Neither
// pulls in Prisma ORM's CLI or migration engine.
import { dataContract } from '@prisma/composer-prisma-cloud/orm';
import type { Contract } from '../contract.d.ts';
import contractJson from '../contract.json' with { type: 'json' };
export const widgetContract = dataContract<Contract>(contractJson);

// service.ts — the DEPENDENCY end. load() hands back a typed Prisma ORM
// client, built by the framework from the contract plus the injected URL.
export default compute({
  name: 'widgets',
  deps: { db: postgres(widgetContract) },
  build: node({ module: import.meta.url, entry: '../dist/server.mjs' }),
});

// server.ts — the client is ready to query, typed by the contract:
const { db } = service.load();
await db.orm.public.Widget.create({ label });

// module.ts — the RESOURCE end. It takes the contract, the prisma.config.ts
// PATH (a plain string the deploy reads, never imported), and the ref every
// deploy migrates the database to.
export default appRoot('orm-demo', ({ environment, provision }) => {
  const db = provision(
    postgres({
      name: 'database',
      contract: widgetContract,
      config: './prisma.config.ts',
      targetRef: resolve([environment.name], ([name]) => (name === 'dev' ? '@contract' : name)),
    }),
    { id: 'database' },
  );
  provision(widgetsService, { id: 'widgets', deps: { db } });
});
```

The two ends of the resource pull in opposite directions, so they enter by different doors. The **contract** is *consumed*: it types and wires the resource. The **`prisma.config.ts`** is *located*, by path only — deploy-only metadata the migration step reads to find the emitted `contract.json` and the migrations directory. The app build never imports it, because importing it would pull Prisma ORM's CLI, migration engine, and source providers into the user's bundle. One contract per database.

At deploy, the lowering gains a migration step per `postgres` resource. Composer's whole behaviour towards the ORM is one sentence: **on every deploy and every `prisma dev` converge, for every ORM database, Composer runs the equivalent of `prisma db migrate --to <targetRef>` against the database it provisioned, and shows the ORM's result as the ORM wrote it.** A deploy never changes a database's policies.

[`targetRef`](../03-domain-model/glossary.md#targetref) is required and takes a ref name or `@contract`, the ORM's name for the commit's own contract. A **[ref](../03-domain-model/glossary.md#ref)** is a committed file, `migrations/app/refs/<name>.json`, naming the contract the next deploy of an environment must reach, with any invariants and policies the database must have; the user keeps it, and a deploy never writes it. An **invariant** is a named postcondition established by a `data`-class migration step (a backfill, say), which the database's marker records once its step runs. `targetRef` accepts a deploy-time value, so an app can compute it from the environment name; it lives in the node's props, which Load resolves. Anything else `prisma db migrate --to` takes is refused when the node is declared, or, for a deploy-time value, when the deploy lowers it: `@empty` would let a mistake in the app's code empty a database, `@db` names no target, and a hash or a migration directory name in an app's code is a ref kept in the wrong place. Composer reads a named ref with the ORM's own ref reader and hands it to the ORM whole, its policies included. A module whose migrations ship inside its own package targets `@contract`, because an app cannot add a ref file there.

When a ref declares policies that differ from the database's, the ORM refuses the migrate and nothing runs; a new database has the ORM's default policies, so a ref that declares others fails the database's first deploy the same way. Composer never gives the ORM the consent to write a ref's policies. Whoever administers the database applies them by hand, with `prisma db migrate --to <ref> --permit-policy-change --db <url>`, and the next deploy proceeds. A consent setting on the node or the deploy would stay in place after the change it was meant for, so every later edit to the ref's policies would reach the database on merge without anyone deciding it.

The step runs on every deploy, whether or not anything in the repository changed, because only the ORM can tell whether anything is pending: the database may have been moved by hand, or the ref's policies may be the only change. Composer does not read the marker to decide, and the migration resource asks the deploy engine for an update on every plan. Composer tells the ORM the command it ran — the config path, `--to <targetRef>`, and that the database was given explicitly — so the commands the ORM advises repeat `--to <targetRef>`, and it writes `prisma` where the ORM's advice names its binary as `{bin}`. Only a failure to connect is retried; anything the ORM returns or throws is the result. On success, when something was applied, the deploy prints the ORM's summary as its own line naming the migration step, such as `shop.database.migration: Applied 1 migration(s) …`; when nothing was pending it prints nothing extra.

When the ORM's migrate fails, the deploy fails with the ORM's error: its code, summary, why, next actions and docs link, under one line Composer writes naming the database and the command it ran, `<address>: Composer ran prisma db migrate --to <targetRef> on this database.` Composer writes no advice of its own for a migration failure. It keeps its own errors only for what it checks before the ORM runs: the emitted contract `prisma.config.ts` names cannot be read, has no storage hash, or differs from the contract the node was declared with.

**The pipeline replays what was authored; it never authors.** A deploy only migrates. It never runs `db update`, `db init` or `db sign`; synthesizing schema from the contract is an authoring-time activity that belongs to the ORM's own commands, held by the user or their agent. The migration resource's persisted props carry only compact contract identity, the ref name and the config and migrations paths, never the full emitted contract, so `contract.json` stays out of Alchemy state.

Bare `postgres()` is unchanged: the untyped escape hatch, the `any` of data deps, the same role `http()` plays for communication.

## Reasoning

Prisma ORM's surface fits this shape with almost no adaptation. Its contracts are committed artifacts (`contract.json` + `contract.d.ts`) whose branded `storageHash` type puts the schema version in the type system; its runtime is generic over the emitted type with no client codegen and accepts an explicit connection string, which matches how the framework injects bindings; and its control API exposes the migrate operation the deploy step needs.

The ORM's continuous-deployment model is one command, `prisma db migrate --to <ref>`, run on every deploy: the team states in the repository where each environment must be, and the ORM works out what to run and refuses anything the database's policies forbid. A deploy pipeline built that way is hard to set up wrongly, because it has nothing to decide. Composer follows that model exactly, so the ORM's documentation describes what a Composer deploy does, and every ORM feature that acts during a migrate, policies included, works in a Composer deploy without Composer changing.

**The binding is a typed client, which amends [ADR-0015](ADR-0015-dependencies-resolve-to-bindings-clients-are-app-side.md) rather than violating it.** ADR-0015's principle is that a binding is the most-derived thing the contract alone can construct; it lands on `{ url }` for bare postgres because constructing more would bless a driver. A dependency that carries a Prisma ORM contract *can* construct the typed client from the contract alone — contract plus URL is the client's entire input. Because "data contracts are Prisma ORM" is a framework-level decision, Prisma ORM is blessed the way RPC is: this dependency kind gets a client, while bare postgres keeps `{ url }`. The dependency cost is contained by packaging — the primitive lives behind its own subpath entry, never re-exported from the index — so a service that opts out never loads `@prisma/orm-postgres` or `pg` at runtime.

> Amended by [ADR-0055](ADR-0055-the-postgres-binding-builds-clients-with-the-apps-options.md): contract plus URL is not the client's entire input. A contract with an extension type needs the pack's runtime extension, and apps pass other runtime options too. Composer still builds the default client, and the binding's `clientWith(options)` builds one with the app's options over the same pool.

**Consume the contract; locate the config.** The runtime and the type system need to *consume* the contract: `contract.json` (the data the framework hands the runtime at *hydrate* — the boot-time step that builds each dependency's client) and `contract.d.ts` (types), both lightweight and importable into the app build with no deploy machinery attached. The deploy migration step needs to *locate* the config — the `prisma.config.ts` from which Prisma ORM resolves the emitted `contract.json` output and the migrations directory — but it needs only the **path**, a string, read at deploy time. Passing the config as a path rather than an import is what keeps Prisma ORM's CLI and migration engine out of the user's bundle while still giving the deploy lowering what it needs. The config names no database: the deploy passes the ORM the one it provisioned. The migration resource persists only a compact attestation of the declared contract and reloads the full emitted contract at reconcile time. A single contract is Prisma ORM's mainline single-space model, so the user authors one contract that serves every consuming module. Each consumer sees the full contract type; per-consumer least-privilege slices are the deferred multi-contract extension (see Alternatives).

**Schema checking is a build/deploy-time job, not a runtime one.** The authoritative check is the deploy. The ORM's migrate walks the authored graph from the marker's state to the ref, is resume-safe, and writes the marker atomically with each apply, so a failed deploy leaves marker and database unchanged. A deploy guarantees the database is at the node's ref, not at the contract the code was built against. A ref may trail the code on purpose, as the ORM's model allows, and keeping it current is the user's job in the pull request that changes the contract. The runtime binding does no schema verification — it just builds the client — so a running service can never be crashed (nor meaningfully warned) by a runtime marker check. The framework injects the connection URL at hydrate, so user code never reads the environment.

> Amended 2026-10-02: **a service that uses a database deploys only after that database's migration has completed.** The guarantee above needs this order: without it, new code can start against a database that is not yet at its ref. A service that uses an ORM database deploys only after that database's migration has completed. The database's `url` output is the connection string alone, so the deploy engine knows it while planning, and environment rows built from it do not wait for the migration. A separate `migration` output references the migration, and a service's deployment waits for it through its `app` prop, as it waits for the services it reads. The deploy engine treats an unresolved `app` as unchanged, so a migration step that runs on every deploy does not replace the deployment; under `prisma dev`, the local deployment provider leaves `app` out of its comparison for the same reason. A resource that reads `url` does not wait for the migration unless it also depends on the `migration` output. A failed migration stops the new code from shipping. Old code still runs against the new schema in the window between the migration finishing and the new deployment going live. What keeps that window safe is the ORM's model: a migration that loses data or widens access needs the consent given when it was planned, and the ref's policies say what the database allows at all.

## Consequences

- Services get schema-typed data access with the schema version enforced at the type level and at Load; at deploy, what is enforced is the ref.
- Every app's ORM database names its `targetRef`. An app that deploys to environments commits a ref per environment, for example with `prisma migration ref set production <newest migration>`, and moves it in the pull request that changes the contract.
- `@prisma/composer-prisma-cloud` requires the application to install the Prisma ORM facade (and transitively `pg`); runtime weight is carried only by importers of the subpath. How that requirement is expressed — a peer dependency at one exact version — is [ADR-0046](ADR-0046-the-orm-facade-is-a-peer-dependency.md).
- The deploy pipeline becomes schema-aware: a ref with no authored migration path from the database's state, or whose policies differ from the database's, fails the deploy before any database change, with the ORM's own error and advice.
- A database a Module provisions for itself targets `@contract`, because the app cannot commit refs into the Module's package. Such a database migrates to the package's contract on every deploy, can declare no policies, and moves when the app upgrades the package, in every environment on its next deploy, so a team cannot hold one environment back while another moves. This is a known limitation: the ORM keeps refs beside the migrations, and for a package the migrations directory belongs to the package's author, not to the team that deploys it. Where an app could keep refs for a package's migrations is an open question.
- A shared database exposes the whole contract to every consumer; per-consumer data slices are the deferred multi-contract extension. The topology still shows each data edge.
- ADR-0015 is amended as described; ADR-0012 (the state store stays plain SQL) is untouched.

## Alternatives considered

- **Binding = `{ url, contractJson }`, client constructed app-side** — keeps ADR-0015 as written and packs driver-free, at the cost of the framework not constructing the least-privilege client it has every input for. Rejected: Prisma ORM is framework-blessed, not an arbitrary driver.
- **Multi-contract resource declarations mapped to Prisma ORM contract spaces** — the fuller model: the resource declares the set of contracts it hosts (the aggregate, in code), each consumer's slice is a contract space, disjointness is Prisma ORM-verified, and the space id lives on the contract declaration (never derived from topology names, so renames don't read as conflicts). Deferred, not rejected: it depends on multi-peer contract-space support whose edges are unproven, and a single contract needs none of it. Recorded as the extension path.
- **Deriving a database's contract set from wiring** instead of declaring it — superseded by the single-contract model; in the multi-contract extension the explicit declaration wins anyway (owner consent, visible edits).
- **`dbUpdate` (synthesized plans) at deploy** — rejected outright; authored migrations are the only production schema path.
- **`dbInit` (additive synthesis) on the first deploy of a fresh database** — adopted in the first version of this record and reversed on 2026-08-25. It ran unreviewed schema operations in production, and it signed the marker without any authored migration existing, so the first contract change stranded the user with no migration path from the marker's hash: a verified field failure. Replay-only makes that trap impossible, since a marker can only carry a hash the authored graph reaches.
- **Composer decides whether to migrate.** Earlier versions compared the database's marker with the target ref and skipped the ORM when they judged the database already there, and the deploy engine skipped the step when the node's target was unchanged. Rejected: it copied a decision the ORM makes, never noticed a database moved by hand, and could not see a change to a ref's policies, so such a change never deployed.
- **The target defaults to the commit's contract.** Earlier versions migrated to the emitted contract unless `targetRef` was set. Rejected: the ORM's model is that a deploy migrates to a ref the team commits to.
- **Composer's own refusal text for a missing migration path.** Earlier versions replaced the ORM's error with Composer's own refusal, `MIGRATION_PATH_NOT_FOUND`, and wrapped other ORM failures as `RUNNER_FAILED`. Rejected: it lost the ORM's reason and offered `prisma db update` only for local iteration, which led an agent to propose resetting a shared development database whose correct fix was `db update`.
- **Refusing a ref that declares policies.** From 2026-11-23 a deploy failed with `TARGET_REF_POLICIES_UNSUPPORTED` when the ref declared policies, and with Composer's own `TARGET_REF_NOT_FOUND` when the ref could not be read. A stopgap until the deploy could pass policies to the ORM; removed by this decision, and an unreadable ref is now the ORM's error.
- **A consent setting on the database node, or a `prisma deploy` flag.** Rejected: either stays in place after the change it was meant for, so any later edit to a ref's policies would be applied on merge without anyone deciding it. A flag would also put an ORM concept into Composer's core command.
- **A sibling npm package for the primitive** — cleanest isolation, rejected for package proliferation; the subpath entry achieves the isolation that matters.

## Related

- [ADR-0015](ADR-0015-dependencies-resolve-to-bindings-clients-are-app-side.md) — amended: Prisma ORM joins the protocol-owned kinds whose binding is a client.
- [ADR-0013](ADR-0013-resources-are-provisioned-by-modules-deps-are-declarations.md) — the slot model this plugs into.
- [ADR-0012](ADR-0012-the-state-store-speaks-sql-directly.md) — unaffected; the state store's deferral stands.
- `docs/design/03-domain-model/glossary.md` § Data Contract / Aggregate Contract — the semantics; the aggregate becomes real in the deferred multi-contract extension.
