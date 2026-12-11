# ADR-0069: A template Service reads its configuration from the environment

## Decision

A template Service, written with `service({ install, build, start })` in `config()`, is the user's own app code, unmodified. It is configured the way it would be on any other platform: through environment variables, such as `API_URL` and `WEB_URL`, the URLs of the app's Services. This is a scoped exception to the principle "No globals — all dependencies are injected". The principle governs code written with Composer's model. It applies to a template Service once the user moves it to code with `appRoot()` and `compute()`, where typed clients replace the variables.

## Reasoning

The template exists for apps that do not use Composer's model yet. Their code reads `process.env`, and asking them to adopt service nodes and typed clients before their first deploy would defeat the purpose of the template. The principle's reason, that typed, injected dependencies keep wiring checkable and free of discovery, applies to code that has a service node to inject into. A template Service has none.

## How Composer writes the variables

Each Service's URL variable is a `url-variable` node that `config()` provisions beside its Service. It writes two project rows: the URL row (`API_URL`), whose value is the Service's full URL with no trailing slash (the platform's endpoint domain, with `https://` added when the platform reports it without a scheme), and a marker row, `COMPOSER__OWNS_API_URL`, written first and holding the Service's address. The compute node kind knows nothing about them.

The Service's provision id is its entry's key unless the entry sets `service({ id })`; the URL variable and its node are always named after the key, so renaming a key that sets `id` keeps the Service and its URL and changes only the variable. The node's id is the key in lower case (`apiUrl` for `api` and for `Api`), like the variable, so a key that changes only its case keeps the node and the variable's rows. The node names its Service by the Service's provision id, `service: 'api'`, and the lowering finds it as the node's sibling (`shop.apiUrl` → `shop.api`). [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) gives a node one name, its full address, and rejected relative references for `serviceOrigin()`. Neither of the forms it allows works here. A full address (`shop.api`) is wrong under `prisma deploy --name`, which renames the root, as it is for `serviceOrigin()`. A dependency edge from the URL node to the Service would order the URL node after the Service's Deployment, and the rows must exist before it. The sibling id is written only by `config()`, never by a user, so it adds no second way for a user to write an address. The graph has no edge between the two nodes; the link is in the URL node's props.

A URL variable is not a node of the application topology and has no row of its own: its rows are project variables, which ADR-0057 keeps out of the topology. The target's reporter leaves it out, so a template app sends the platform the same topology as the same app written in code. Core still records it in the deploy's list of nodes, with no deployed entities, as it records any resource that creates nothing reportable. So the user sees a `shop.apiUrl` row with nothing deployed in `prisma deploy`'s table and in its `--json` output. Removing it would need a member on core's descriptor that only this node kind uses.

Project variables reach every deployment of the project; there is no per-service scope, which is why every Service sees every URL. A project row reaches only the deployments created after it (PRO-211), so every deployment of the lowering waits for every project row the lowering writes and is replaced when one changes. That is a general rule of the target, recorded in [`alchemy-lowering.md`](../05-prisma-cloud/alchemy-lowering.md), not a template rule. The target declares a lowering's project rows from the graph, all at once, the first time a node asks for them, whether that is a URL variable or a deployment. So the rows exist before every deployment whatever order core lowers the nodes in.

### Ownership of rows outside `COMPOSER_`

These are the first rows Composer writes outside the `COMPOSER_` namespace, which [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) and [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md) treat as the proof that a row is Composer's. For a URL row the name proves nothing, since a user could set `API_URL` themselves, so the marker row stands in for the namespace:

- The deploy preflight refuses, before any change, a URL row that exists with no marker beside it, and prints the command that deletes it.
- Both rows are declared with adoption on, like Composer's `COMPOSER_` rows, so a deploy that resumes after an interruption takes over the rows it already wrote.
- They declare no former ID, because no earlier release wrote them.
- The marker key starts with `COMPOSER__`. Every key `composerKey` derives starts with `COMPOSER_` and a letter or digit, so the marker cannot collide with a service's own rows.

The check is weaker than the namespace. It runs at preflight and adoption happens at apply, so a user row created between the two is adopted and overwritten. A user who deletes Composer's URL row and sets their own while the marker remains passes the check, and their row is adopted too. Both need a user to change the project's variables during or after a deploy, and the guide states them.

When the user moves to code, nothing writes the URL rows any more, and the next deploy deletes both rows. If the code reads one of them as a platform variable (`variable({ name: 'API_URL' })`), that deploy would delete a row the service reads, and the preflight's check that platform variables are set would pass, because Composer's row still holds a value. So the preflight also refuses a platform variable the app reads when its marker row exists and no URL variable in the graph writes it. The user deploys once without reading the variable, or deletes both rows, then sets their own.

## Databases and buckets

`config()` also takes `prismaPostgres()` and `bucket()` entries. Their variables are named after the entry's key, as a Service's URL is: a database writes `<KEY>_URL` (the direct connection string) and `<KEY>_URL_POOLED`, and a bucket writes `<KEY>_ENDPOINT`, `<KEY>_BUCKET`, `<KEY>_ACCESS_KEY_ID` and `<KEY>_SECRET_ACCESS_KEY`. A database keyed `database` writes `DATABASE_URL` and `DATABASE_URL_POOLED`. Only a database entry may write those two names; a Service keyed `database` is refused, because its URL in `DATABASE_URL` would be a mistake. Like `service()`, both entries take `id`, their provision id; the key still names the variables, so renaming a key that keeps `id` keeps the database or bucket. The bucket entry is `bucket()` from `@prisma/composer-prisma-cloud/control`. The package root's `bucket()` is the code node, which takes `name` and, with no argument, is a dependency. The two share a name as the two `service()` functions do (ADR-0070): the type checker refuses the code node as an entry, and `config()` refuses it when the config loads with an error that names the import to use.

The database is a `raw-postgres` node and the bucket an `s3` node at the entry's address: the nodes `rawPostgres()` and `bucket()` give in code. So each Branch gets its own database and bucket, the local emulators provide them under `prisma dev`, and moving to code keeps them. One `resource-variables` node (`shop.databaseVariables`) writes an entry's variables, with a marker row for each, exactly as a URL variable does: the same preflight checks, the same adoption, the same deletion on moving to code. The target declares the database's and bucket's resources once per lowering, for whichever of the resource node and the variables asks first, so the rows never depend on the order nodes lower in.

### A project with a default database

A project created in the Console or through the Management API has a default database. A config cannot list that database yet, so a template app deploys beside it and leaves it alone, as an app written in code does: the database has no `logicalId`, so it does not belong to the deploy. A `prismaPostgres()` entry creates a new database.

The Management API used to write the platform's own `DATABASE_URL` and `DATABASE_URL_POOLED` for a default database, marked as managed by the system, and Composer's provider refuses to change such a row ([ADR-0048](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md)). It no longer writes them, but older projects keep them. So the preflight stops before any change when a template variable's name is a system-managed row, which in practice means an entry keyed `database` in such a project. The message names the variable and says to use another key. A project's default database by itself stops no deploy.

### The migration command

Whoever owns a database owns its migration (glossary, Data Contract), so the command is on the database: `prismaPostgres({ migrate, dir })`, and `rawPostgres({ name, migrate, dir, module })` in code, which a template database becomes when the app moves to code. Paths follow [ADR-0004](ADR-0004-paths-resolve-relative-to-the-authoring-file.md): in code, `dir` is relative to the authoring module, which `module: import.meta.url` names, as `node({ module })` does, so a packaged Module's command runs in its own package; a template database is written in `prisma.config.ts`, and its `dir` is relative to that file. `migrate` is a resource prop, so it may be a value computed with `resolve()`, which Load resolves ([ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)); In `config()`, `migrate` may be a function that receives `{ environment }`, as an app body does, and returns such a value.

It runs on the deploying machine, in `dir`, after the database exists, on every deploy and every `prisma dev` converge, so it must be safe to repeat and work with the Version still serving. It is a `PrismaCloud.MigrateCommand` resource whose diff always asks for an update, as the ORM migration resource's does. Which Deployments wait for it follows the ORM node's rule (ADR-0022, amended 2026-10-02): a Service that consumes the database waits, through the database's `migration` output, and no other. A template Service consumes every template database, because it reads every template variable: the rows that hold a database's connection strings carry its migration, and every Deployment, which waits for every template row, waits for it too. A failure stops the deploy and the Versions of the Services that wait keep serving.

Its environment is the deploying shell's with this database's connection strings over it, as `DATABASE_URL` and `DATABASE_URL_POOLED`. Under `prisma dev`, whose emulator has no pooler, `DATABASE_URL_POOLED` is the direct string, as the template's `<KEY>_URL_POOLED` is, so a command reading it behaves the same in dev and deployed. A hosted database that reports no pooled string fails the deploy, so Composer never writes the direct string where a pooled one is promised. The names do not follow the entry's key, because a code-form `rawPostgres()` has no key, and the same command must run the same way after moving to code. So a database keyed `orders` gives its Services `ORDERS_URL` while its migration sees `DATABASE_URL`. Nothing else is added: no other entry's variables.

Alchemy writes a resource's props to deploy state as they are; a `Redacted` value is stored as plain text inside a marker. So the migration's props hold no connection string: the lowering keeps them in the deploying process and the props carry only the key they are kept under, the migration's resource ID. This keeps the strings out of this resource's own deploy-state entry, and nothing more: it is a partial measure, because `OrmMigration` keeps its `url` in its props and the template variable rows hold the same strings, until Prisma Cloud's connection entity lands. A failure's output has each connection string, and the password inside it, replaced by `<hidden>`; the deploy's list of known secrets is not extended, so the rest of what the deploy prints is unchanged. A template database's command needs the folder of `prisma.config.ts`, which lowering is given as `LowerOptions.configDirectory`.

An ORM 8 app can migrate with `prisma db migrate --to <ref> --db "$DATABASE_URL"` here, or, in code, with the ORM's `postgres()` node ([ADR-0022](ADR-0022-data-deps-carry-a-prisma-orm-contract.md)), which checks the contract first. The command is the user's: Composer runs whatever it says, including commands ADR-0022's own path never runs, such as `db push`. ADR-0022 is amended to say its rule that a deploy only migrates governs the ORM node, and ADR-0005's amendment counts this as the second command the framework runs as written.

## Declared variables

`config()` takes `variable({ name })` and `variable.secret({ name })` entries, the platform variable nodes of [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md), re-exported from `/control`. Every template Service reads every declared variable: `config()` gives each template Service an input with one required field per declared variable and binds each field to the variable's value. So ADR-0064 applies to template Services unchanged, with no rule of its own: the deploy refuses a missing value, a node read by a Service is required as ADR-0064 requires it, `prisma dev` gives each Service the variables its markers name ([ADR-0058](ADR-0058-prisma-dev-reads-secrets-from-the-app-secrets-and-never-invents-them.md)), and a changed value replaces the Services' deployments through their triggers. The Service itself never calls `input()`; it reads `process.env`, where the platform puts every row and `prisma dev` puts the marked ones. A variable entry has no `id`: its key is its provision id, and renaming it loses nothing, since the node creates nothing on the platform. A declared name another entry's variables use is refused when the config loads.

## Consequences

- The framework writes the template variables (`<KEY>_URL` for Services, and the database and bucket variables) only for template apps, never for an app written in code.
- A template database writes `DATABASE_URL` when its entry is keyed `database`. That is the one case where Composer writes that name (ADR-0048).
- A template app deploys into a project with a default database and leaves that database alone. It stops only when it would write a variable Prisma Cloud manages itself.
- A database's migration sees `DATABASE_URL` whatever the entry's key, and only the Services that consume the database wait for it; every template Service consumes every template database.
- Moving to code keeps every address and every migration; the variables stop being written and the next deploy deletes them, unless the code reads one as a platform variable, which the preflight refuses.
- Composer refuses to write over a template variable it did not write, within the limits above.
- The preflight reads one more row for each platform variable that is set, to look for its marker.
- A template app's topology on the platform is the topology of the same app in code.

## Alternatives considered

- **No exception: template Services get no URLs.** Rejected: two Services that cannot find each other are not a usable app.
- **Inject the URLs through a client library.** Rejected: it requires changing the user's code, which the template exists to avoid.

## Related

- [`../01-principles/architectural-principles.md`](../01-principles/architectural-principles.md) — "No globals — all dependencies are injected".
- [ADR-0005](ADR-0005-users-build-the-framework-assembles.md) — its amendment covers how template Services are built.
