# ADR-0069: A template Service reads its configuration from the environment

## Decision

A template Service, written with `service({ install, build, start })` in `config()`, is the user's own app code, unmodified. It is configured the way it would be on any other platform: through environment variables, such as `API_URL` and `WEB_URL`, the URLs of the app's Services. This is a scoped exception to the principle "No globals — all dependencies are injected". The principle governs code written with Composer's model. It applies to a template Service once the user moves it to code with `appRoot()` and `compute()`, where typed clients replace the variables.

## Reasoning

The template exists for apps that do not use Composer's model yet. Their code reads `process.env`, and asking them to adopt service nodes and typed clients before their first deploy would defeat the purpose of the template. The principle's reason, that typed, injected dependencies keep wiring checkable and free of discovery, applies to code that has a service node to inject into. A template Service has none.

## How each Service receives the variables

Composer sends every template variable of the app to every template Service, with the request that creates the Service's deployment, and the platform stores them on that Service. How Composer sets, changes and removes them there is the subject of [Composer stores the variables it sets on the service they belong to](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md).

Each Service's URL variable is a `url-variable` node that `config()` provisions beside its Service. The variable (`API_URL`) holds the Service's full URL with no trailing slash: the platform's endpoint domain, with `https://` added when the platform reports it without a scheme. The compute node kind knows nothing about it.

The Service's provision id is its entry's key unless the entry sets `service({ id })`; the URL variable and its node are always named after the key, so renaming a key that sets `id` keeps the Service and its URL and changes only the variable. The node's id is the key in lower case (`apiUrl` for `api` and for `Api`), like the variable, so a key that changes only its case keeps the node and the variable. The node names its Service by the Service's provision id, `service: 'api'`, and the lowering finds it as the node's sibling (`shop.apiUrl` → `shop.api`). [A node's address is its full path](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) gives a node one name, its full address, and rejected relative references for `serviceOrigin()`. Neither of the forms it allows works here. A full address (`shop.api`) is wrong under `prisma deploy --name`, which renames the root, as it is for `serviceOrigin()`. A dependency edge says that one node waits for the other to be live, and here neither does: the value comes from the Service's domain, which is known before its deployment. The sibling id is written by `config()`, or by a tool that generates a template app's files (below). It is not meant for a user to write, so it is not offered as a second way to write an address. The graph has no edge between the two nodes; the link is in the URL node's props.

A URL variable is not a node of the application topology and creates no resource. The target's reporter leaves it out, so a template app sends the platform the same topology as the same app written in code. Core still records it in the deploy's list of nodes, with no deployed entities, as it records any resource that creates nothing reportable. So the user sees a `shop.apiUrl` row with nothing deployed in `prisma deploy`'s table and in its `--json` output. Removing it would need a member on core's descriptor that only this node kind uses.

Every Service receives every template variable, because Composer does not know which ones a Service's code reads. So a change to one value, or an added or removed entry, replaces every Service's deployment.

The same holds for a variable the user sets on the platform. The Service reads it from `process.env`, Composer cannot see that it does, and the platform gives a deployment only the variables that exist when it is created. So a deploy after the user added, changed or removed a variable replaces every Service's deployment, whether or not the config declares it. When it is set on one Service, only that Service is replaced. In an app in Composer code only the variables a service reads through its input count, and those set on the service itself ([ADR-0075](ADR-0075-a-deploy-replaces-a-service-whose-variables-changed-on-the-platform.md)).

### A template app written out as files

A tool can write a template app out as code: `prisma deploy` generates a `module.ts` with a `compute()` Service for some Next.js apps. That Service is still the user's unmodified app, so the generated root should provision the same `url-variable` node, with `urlVariable({ service: 'web' })` from `@prisma/composer-prisma-cloud`. `config()` calls the same function, which derives the node's id and the variable's name from the key, which is the Service's provision id unless `key` is set, and refuses the names `config()` refuses, so the Service and its variable keep their addresses when a deploy goes from one form to the other. Without the node, a deploy that goes from `config()` to generated files deletes the variable from the Service.

`urlVariable()` is exported from the package root because a `module.ts` is app code, which never imports `/control` ([ADR-0017](ADR-0017-control-plane-loads-through-the-app-config.md)). It is meant for such tools, and nothing enforces that. In an app its author writes in code, a service reads its own URL with `origin()` ([ADR-0039](ADR-0039-a-compute-services-own-origin-is-a-target-resolved-property.md)) and another's through a connection.

### A variable the user has set under the same name

A template variable's name is an ordinary one, so the user can have a variable called `API_URL` too. Set on the branch or in a group, it stays as it is, and the app's Services use Composer's value, because a variable stored on the service is used before one of the branch. Set on one of the app's Services, it is replaced by Composer's value.

When the user moves to code, nothing sets the template variables any more, and the next deploy removes them from each service.

An environment last deployed by a release that stored the template variables on the branch still has them there, each with a marker, `COMPOSER__OWNS_<NAME>`, until its next deploy deletes both. If the app has moved to code and now reads `API_URL` as a platform variable, that deploy would delete the value the service needs, and the check that platform variables are set would pass, because Composer's old value is still there. So the preflight refuses a platform variable the app reads when its marker exists. The user deploys once without reading the variable, or deletes both, then sets their own.

## Databases and buckets

`config()` also takes `prismaPostgres()` and `bucket()` entries. Their variables are named after the entry's key, as a Service's URL is: a database writes `<KEY>_URL` (the direct connection string) and `<KEY>_URL_POOLED`, and a bucket writes `<KEY>_ENDPOINT`, `<KEY>_BUCKET`, `<KEY>_ACCESS_KEY_ID` and `<KEY>_SECRET_ACCESS_KEY`. A database keyed `database` writes `DATABASE_URL` and `DATABASE_URL_POOLED`. Only a database entry may write those two names; a Service keyed `database` is refused, because its URL in `DATABASE_URL` would be a mistake. Like `service()`, both entries take `id`, their provision id; the key still names the variables, so renaming a key that keeps `id` keeps the database or bucket. The bucket entry is `bucket()` from `@prisma/composer-prisma-cloud/control`. The package root's `bucket()` is the code node, which takes `name` and, with no argument, is a dependency. The two share a name as the two `service()` functions do (ADR-0070): the type checker refuses the code node as an entry, and `config()` refuses it when the config loads with an error that names the import to use.

The database is a `raw-postgres` node and the bucket an `s3` node at the entry's address: the nodes `rawPostgres()` and `bucket()` give in code. So each Branch gets its own database and bucket, the local emulators provide them under `prisma dev`, and moving to code keeps them. One `resource-variables` node (`shop.databaseVariables`) declares an entry's variables, and each Service receives them exactly as it does a URL. The target declares the database's and bucket's resources once per lowering, for whichever of the resource node and the Services asks first, so the order nodes lower in does not matter.

### A project with a default database

A project created in the Console or through the Management API has a default database. A config cannot list that database yet, so a template app deploys beside it and leaves it alone, as an app written in code does: the database has no `logicalId`, so it does not belong to the deploy. A `prismaPostgres()` entry creates a new database.

The Management API used to write the platform's own `DATABASE_URL` and `DATABASE_URL_POOLED` for a default database, marked as managed by the system. It no longer writes them, but older projects keep them. An entry keyed `database` works in such a project too: its Services receive the URL of the app's database, and the platform's variable is not changed.

### The migration command

Whoever owns a database owns its migration (glossary, Data Contract), so the command is on the database: `prismaPostgres({ migrate, dir })`, and `rawPostgres({ name, migrate, dir, module })` in code, which a template database becomes when the app moves to code. Paths follow [ADR-0004](ADR-0004-paths-resolve-relative-to-the-authoring-file.md): in code, `dir` is relative to the authoring module, which `module: import.meta.url` names, as `node({ module })` does, so a packaged Module's command runs in its own package; a template database is written in `prisma.config.ts`, and its `dir` is relative to that file. `migrate` is a resource prop, so it may be a value computed with `resolve()`, which Load resolves ([ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)); In `config()`, `migrate` may be a function that receives `{ environment }`, as an app body does, and returns such a value.

It runs on the deploying machine, in `dir`, after the database exists, on every deploy and every `prisma dev` converge, so it must be safe to repeat and work with the Version still serving. It is a `PrismaCloud.MigrateCommand` resource whose diff always asks for an update, as the ORM migration resource's does. Which Deployments wait for it follows the ORM node's rule (ADR-0022, amended 2026-10-02): a Service that consumes the database waits, through the database's `migration` output, and no other. A template Service consumes every template database, because it reads every template variable, so its Deployment waits for the migration of each one. A failure stops the deploy and the Versions of the Services that wait keep serving.

Its environment is the deploying shell's with this database's connection strings over it, as `DATABASE_URL` and `DATABASE_URL_POOLED`. Under `prisma dev`, whose emulator has no pooler, `DATABASE_URL_POOLED` is the direct string, as the template's `<KEY>_URL_POOLED` is, so a command reading it behaves the same in dev and deployed. A hosted database that reports no pooled string fails the deploy, so Composer never writes the direct string where a pooled one is promised. The names do not follow the entry's key, because a code-form `rawPostgres()` has no key, and the same command must run the same way after moving to code. So a database keyed `orders` gives its Services `ORDERS_URL` while its migration sees `DATABASE_URL`. Nothing else is added: no other entry's variables.

Alchemy writes a resource's props to deploy state as they are; a `Redacted` value is stored as plain text inside a marker. So the migration's props hold no connection string: the lowering keeps them in the deploying process and the props carry only the key they are kept under, the migration's resource ID. This keeps the strings out of this resource's own deploy-state entry, and nothing more: it is a partial measure, because `OrmMigration` keeps its `url` in its props and the Deployments' `variables` hold the same strings, until Prisma Cloud's connection entity lands. A failure's output has each connection string, and the password inside it, replaced by `<hidden>`; the deploy's list of known secrets is not extended, so the rest of what the deploy prints is unchanged. A template database's command needs the folder of `prisma.config.ts`, which lowering is given as `LowerOptions.configDirectory`.

An ORM 8 app can migrate with `prisma db migrate --to <ref> --db "$DATABASE_URL"` here, or, in code, with the ORM's `postgres()` node ([ADR-0022](ADR-0022-data-deps-carry-a-prisma-orm-contract.md)), which checks the contract first. The command is the user's: Composer runs whatever it says, including commands ADR-0022's own path never runs, such as `db push`. ADR-0022 is amended to say its rule that a deploy only migrates governs the ORM node, and ADR-0005's amendment counts this as the second command the framework runs as written.

## Declared variables

`config()` takes `variable({ name })` and `variable.secret({ name })` entries, the platform variable nodes of [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md), re-exported from `/control`. Every template Service reads every declared variable: `config()` gives each template Service an input with one required field per declared variable and binds each field to the variable's value. So ADR-0064 applies to template Services unchanged, with no rule of its own: the deploy refuses a missing value, a node read by a Service is required as ADR-0064 requires it, `prisma dev` gives each Service the variables its markers name ([ADR-0058](ADR-0058-prisma-dev-reads-secrets-from-the-app-secrets-and-never-invents-them.md)), and a changed value replaces the deployments of the Services that read it, which is all of them. The Service itself never calls `input()`; it reads `process.env`, where the platform puts every variable of the branch and `prisma dev` puts the marked ones. A variable entry has no `id`: its key is its provision id, and renaming it loses nothing, since the node creates nothing on the platform. A declared name another entry's variables use is refused when the config loads.

## Consequences

- The framework sets the template variables (`<KEY>_URL` for Services, and the database and bucket variables) only for template apps, including one a tool has written out as files, never for an app its author writes in code.
- A template database keyed `database` gives its Services `DATABASE_URL`. That is the one case where Composer sets that name.
- A template app deploys into a project with a default database and leaves that database, and any variable Prisma Cloud manages for it, alone.
- A database's migration sees `DATABASE_URL` whatever the entry's key, and only the Services that consume the database wait for it; every template Service consumes every template database.
- Moving to code keeps every address and every migration; the variables stop being set and the next deploy removes them from each service.
- The preflight looks for a marker an earlier release left beside each platform variable that is set. The list of what the branch receives holds the marker too, so this takes no extra call.
- A template app's topology on the platform is the topology of the same app in code.

## Alternatives considered

- **No exception: template Services get no URLs.** Rejected: two Services that cannot find each other are not a usable app.
- **Store the variables on the branch, each with a marker that records Composer wrote it, and refuse to deploy when the user has one with the same name.** Every service on the branch received them, also one the app does not deploy, and a user who had already set `DATABASE_URL` could not deploy without deleting or renaming it.
- **Inject the URLs through a client library.** Rejected: it requires changing the user's code, which the template exists to avoid.

## Related

- [ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md) — where Composer stores the variables, and how it removes them.
- [`../01-principles/architectural-principles.md`](../01-principles/architectural-principles.md) — "No globals — all dependencies are injected".
- [ADR-0005](ADR-0005-users-build-the-framework-assembles.md) — its amendment covers how template Services are built.
