# store — Composer Coffee

A readable example Prisma App: a Next.js storefront, a **catalog** module, an
**orders** module, and the shared **cron** module rotating the special of the
day.

```mermaid
flowchart TB
  User((User))

  subgraph Storefront["storefront"]
    SF["Next.js · Compute Service"]
  end
  subgraph Catalog["Module: catalog"]
    CA["catalog · Compute Service"]
    CDB[("Postgres — private")]
    CA --- CDB
  end
  subgraph Orders["Module: orders"]
    OR["orders · Compute Service"]
    ODB[("Postgres — private")]
    OR --- ODB
  end
  subgraph Cron["Module: cron (shared)"]
    SCH["scheduler · Compute Service"]
    PR["promotions runner · Compute Service"]
    SCH -->|"trigger(jobId, scheduledAt)"| PR
  end

  User -->|HTTP| SF
  SF -->|rpc · catalogContract| CA
  SF -->|rpc · ordersContract| OR
  OR -->|rpc · catalogContract| CA
  PR -->|rpc · catalogContract| CA
```

Each module owns its own Postgres; the only edges between components are the
typed RPC contracts. The whole composition is [module.ts](module.ts).

## What each piece shows

- [modules/catalog](modules/catalog) — a self-contained Module: a contract
  (`listProducts`/`getProduct`), a compute service, and a **Prisma
  Next-typed Postgres** it owns. The data schema is
  [contract.prisma](modules/catalog/contract.prisma); the deploy applies
  [migrations/](modules/catalog/migrations) before the service starts, and
  `load()` hands the server a `{ url, client }` binding — queries like
  `db.client.orm.public.Product.where({ id }).first()`, no SQL, no row mapping.
  Consumers wire only the exposed `rpc` port.
- [modules/orders](modules/orders) — a Module with a **boundary input**: it
  owns its (also Prisma-ORM-typed) Postgres but declares `deps: { catalog }`,
  so whoever provisions it supplies a producer of `catalogContract`.
  `placeOrder` calls catalog to price the order at placement time.
- [modules/storefront](modules/storefront) — a real Next.js app. The page
  calls both typed clients; the Buy button is a server action that places an
  order.
- [modules/promotions](modules/promotions) + the shared
  `@prisma/composer-prisma-cloud/cron` module — **composition of a shared
  module**. promotions defines the schedule
  (`rotateSpecial: '30s'`) and the runner that maps the job id to
  `catalog.rotateSpecial()`; the root provisions `cron({ schedule, runner })`
  and wires `catalog.rpc` into its boundary like any other edge. The ★
  special on the menu moves every 30 seconds.

## Run it locally (no cloud)

```sh
pnpm dev   # from examples/store: builds catalog, then prisma dev
```

Runs the **whole real topology** on your machine — every service, its
Postgres and buckets, wired as they deploy, credential-free. The storefront
runs `next dev` (the Next.js adapter's dev server), and orders and promotions
run their source under `bun --watch` (the `dev` command on their `node()`
adapters), so edits to them are picked up without a rebuild and their output
is in your terminal, prefixed with each service's address. Catalog has no
`dev` command, so it shows the other loop: `prisma dev` runs its build and
restarts it when `modules/catalog/dist/` changes.

For the UI alone, the storefront's unit test injects in-memory fakes of
catalog and orders via `mockService`
([page.test.tsx](modules/storefront/app/page.test.tsx)).

See [Running locally](../../docs/guides/running-locally.md), and
[Runtime](../../docs/guides/deploying.md#runtime) for when to run `prisma`
under Bun.

## Deploy

```sh
pnpm prisma deploy
```

To remove it, delete its Project: find the id with `prisma project list`, then
run `prisma project delete <id> --confirm <id>`; see
[Removing an app or an environment](../../docs/guides/deploying.md#removing-an-app-or-an-environment).
Inside the
prisma/composer repository, `pnpm deploy` and `pnpm destroy` wrap both with
the repository's `.env`.
