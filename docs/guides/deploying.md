# Deploying and operating

`prisma deploy` takes your entry file (the one whose default export is the app's root, built with `appRoot()`) and stands the whole app up on Prisma Cloud. To remove the app with every environment, delete its Project with `prisma project delete`. To remove one environment, call the `destroy` operation from `@prisma/composer/control` in a script (see [Removing an app or an environment](#removing-an-app-or-an-environment)). Which **environment** you're touching — `production`, `staging`, a preview such as `pr-42` — is always your choice when you run it, never something in your code.

| You want to… | Run |
| --- | --- |
| Deploy to production | `prisma deploy` |
| Deploy another environment | `prisma deploy --environment <name>` |
| Deploy under a different app name | `prisma deploy --name demo-42` |
| See what is deployed in an environment | `prisma deploy list --environment <name>` (see [Listing what is deployed](#listing-what-is-deployed)) |
| Rename or remove a database or bucket | Keep its old `id`, or name it with `--delete` (see [When a deploy would delete data](#when-a-deploy-would-delete-data)) |
| Remove the app and every environment | `prisma project delete <id> --confirm <id>` (see [Removing an app or an environment](#removing-an-app-or-an-environment)) |
| Remove one environment | the `destroy` operation (see [Removing an app or an environment](#removing-an-app-or-an-environment)) |

## Credentials

The `prisma` commands and the operations you call from a script sign in
differently:

- **`prisma deploy`** signs in the way every `prisma` command does. On your machine, run `prisma auth login` once; it opens a browser and stores a session for one workspace. In CI, set `PRISMA_SERVICE_TOKEN` instead; it overrides any stored session. `prisma dev` needs no sign-in.
- **The operations of `@prisma/composer/control`**, and so a destroy script,
  never use a `prisma auth login` session. `deploy` and `destroy` read two
  environment variables, and each is required once the operation reaches
  Prisma Cloud: `PRISMA_SERVICE_TOKEN`, a service token you create in the
  workspace's settings in the [Prisma Console](https://console.prisma.io), and
  `PRISMA_WORKSPACE_ID`, the workspace's id, shown in the same settings. `dev`
  and `log` read neither, because they never reach the platform.

The first deploy of an app also needs a region, because it creates the app's Project in Prisma Cloud. Set the environment variable `PRISMA_REGION` to a region id, such as `us-east-1`, or pass it in `prisma.config.ts` as `prismaCloud({ region: 'us-east-1' })`; the option wins over the variable. Without either, that deploy stops with "no deploy region is configured". Prisma Cloud refuses an id it does not know when it creates the Project; in `prisma.config.ts` the type check refuses it first. Only the first deploy needs a region, so you can leave `PRISMA_REGION` out after that. A new service or database is created in the region that is set, or else in the Project's region.

A database or service that exists never moves to another region, and no region setting makes a deploy replace it. When no region is set, each one keeps its own. When a region is set and a database or service is in another one, the deploy stops before it changes anything. The error names the database or service, its region, the region that was asked for, and whether that came from `PRISMA_REGION` or from `prismaCloud({ region })`. Run the same command again without that setting. `prisma dev` needs no region.

A fresh checkout with credentials in place, and a region for the first deploy, deploys successfully: the CLI finds or creates everything else. Keep token values out of the repo (an `.env` you source at deploy time, or CI secrets).

## Runtime

The `prisma` bin starts under Node. `prisma deploy` and `prisma dev` load the
entry module (`module.ts` here) and every module it imports, so those modules decide the runtime
`prisma` needs. Run it with your package manager by default:
`pnpm prisma deploy` or `npx prisma deploy`.

`prisma deploy` and `prisma dev` run Alchemy inside the `prisma` process, and the `destroy` operation runs it inside the process that calls it. So Alchemy runs under whatever your modules run under, and the invocation decides that:

| Invocation | `prisma` runs under |
| --- | --- |
| `pnpm prisma …` or `npx prisma …` | Node |
| `bunx prisma …` | Node (the bin's `node` shebang) |
| `bunx --bun prisma …` | Bun |
| `bun node_modules/prisma/dist/prisma.js …` | Bun |

If your modules use Bun APIs (they import `bun`, or call `Bun.serve` when imported), `prisma` must run under Bun:

```sh
bun node_modules/prisma/dist/prisma.js deploy
```

`bun node_modules/.bin/prisma` does not run with pnpm, where that file is a
shell script. The examples in the prisma/composer repository run `prisma`
under Bun, which is why their scripts start with `bun`.

## Configuration

Composer reads its configuration from the `deploy` section of
`prisma.config.ts` and nowhere else:

```ts
// prisma.config.ts
import { defineConfig } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  deploy: defineConfig({
    entry: './module.ts',
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
  }),
});
```

The commands look for `prisma.config.ts` in the directory you run them from
and in its parent directories up to the repository root, and each file may
declare its own `deploy` section. The nearest file that declares one wins,
and its section is used whole: a `deploy` section is never merged key by key
with one further up. The deploy imports that file again while it runs, so keep
the section in the file itself rather than building it somewhere the file
cannot reach.

The section used to be named `composer`. A config that still names it
`composer` keeps working. A config that sets both `deploy` and `composer`
stops with `CONFIG.SECTION_TWICE`; keep `deploy`.

`entry` is the module whose default export is your app's root, built with `appRoot()`. It is relative to `prisma.config.ts`, so `prisma deploy` finds it from any directory below that file. `--entry <path>` on `prisma deploy` or `prisma dev` replaces it for one run, relative to the directory you run the command in.

The section can hold the root itself instead, as `app`:

```ts
// prisma.config.ts
import { appRoot } from '@prisma/composer';
import { defineConfig } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';
import api from './api/service.ts';

export default definePrismaConfig({
  deploy: defineConfig({
    app: appRoot('shop', ({ provision }) => {
      provision(api, { id: 'api' });
    }),
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
  }),
});
```

`app` and `entry` cannot both be set (`CONFIG.APP_AND_ENTRY`), and `--entry` replaces `app` for one run as it replaces `entry`. With none of them, the command stops with `CONFIG.ENTRY_MISSING` before doing any work. `prisma deploy` and `prisma dev` read `app` by importing `prisma.config.ts` with the runtime's own loader, as they import an entry module, so a config that holds the app must load that way too: write imports a TypeScript-aware Node or Bun can load. Your app's code must never import `prisma.config.ts`: it imports the extensions' deploy-only code, which would then ship inside your services.

`prisma dev` keeps its local state, the record of which local service,
database and bucket backs each node, in the directory it runs in. Run
`prisma dev`, `prisma dev url` and `prisma dev stop` from the same directory
each time, normally the one that holds `prisma.config.ts`. Run from another
directory, `prisma dev` starts a second, empty local copy of the app.

**Upgrading from a version that took the entry as an argument.** `prisma
deploy module.ts` and `prisma dev module.ts` now fail with
`CLI.INVALID_ARGUMENTS`: "Too many arguments, expected 0 but encountered
"module.ts"". Add `entry: './module.ts'` to the `deploy` section of
`prisma.config.ts` and run `prisma deploy`, or pass `--entry module.ts`.

Before a command runs, the section is checked: `app`, when set, must be an
app root built with `appRoot()`, `entry`, when set, a non-empty path,
`extensions` a list of extension descriptors with distinct ids, `state` a state
descriptor, and `config` and `secrets`, when set, lists of adapters. Any other key is an error. The
descriptors reach the deploy exactly as your file built them.

Earlier versions read a separate `prisma-composer.config.ts`. That file is no
longer read, and the commands refuse the old setup rather than ignore it:

| Diagnostic | When |
| --- | --- |
| `CONFIG.SECTION_MISSING` | No loaded `prisma.config.ts` declares a `deploy` section, including when there is no `prisma.config.ts` at all. |
| `CONFIG.FIELD_RETIRED` | The section still has `configPath`, which pointed at the old file. |
| `CONFIG.FILE_RETIRED` | A `prisma-composer.config.{ts,mts,mjs,js}` sits next to the `prisma.config.ts` that declares the section. |

All three appear under the Prisma CLI's own `CLI.CONFIG_SECTION_INVALID`
headline. `SECTION_MISSING` is fixed by adding `deploy: defineConfig({ ... })` to
`prisma.config.ts`. `FIELD_RETIRED` and `FILE_RETIRED` are fixed by moving the
old file's `extensions` and `state` into that section, then removing
`configPath` or deleting the old file. Nothing migrates it for you.

If you mount Composer's commands into your own CLI through
`@prisma/composer-cli/family`, note that the `ComposerSection` type is gone: the
section's value is `PrismaAppConfig`, exported from `@prisma/composer/config`.

## Build first

Composer runs the `alchemy` that your app's `@prisma/composer` depends on: it
finds that package beside `@prisma/composer` and starts its entry with Node ([Runtime](#runtime) says
when Alchemy then moves to Bun). Your app does not need `alchemy` as a direct
dependency, and no `node_modules/.bin/alchemy` link is needed on any platform.

`prisma deploy` does not build for you — it assembles what your build produced:

```sh
turbo run build && prisma deploy
```

The one exception is a template Service, whose commands you wrote with `config()` ([below](#template-services)).

Deploy state (what's already provisioned, so re-deploys diff instead of recreate) is stored with the environment it describes, not on your machine — that's the `state: prismaState()` line in the `deploy` section of `prisma.config.ts`. The platform hosts each environment's state behind its API, scoped to that environment's Branch inside the app's Project; nothing extra shows up in the Console. Everyone deploying the app shares it, your laptop and CI see the same world, and two concurrent deploys of the same environment lock each other out instead of corrupting it: while one holds the deploy lease, the second fails immediately with a message naming the holder. If a deploy crashes, its lease expires (about a minute) and the next deploy takes over; a run that outlives its lease has every state operation rejected by the platform, so it can't corrupt the takeover's state. State lives and dies with its environment: deleting an environment's Branch — or the whole Project — removes that environment's state with it (production's state lifetime is spelled out under Destroying below).

## Template Services

An app made only of Services can skip the root module and the build step. Write each Service's commands in `prisma.config.ts` with `config()`, and `prisma deploy` runs them. A Service written this way is a template Service:

```ts
// prisma.config.ts
import { config, service } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  deploy: config('shop', {
    api: service({ dir: './api', install: 'npm ci', build: 'npm run build', start: 'node dist/server.js' }),
    web: service({ dir: './web', install: 'npm ci', build: 'npm run build', start: 'npm start' }),
  }),
});
```

`config(name, entries)` writes the whole `deploy` section: an app root named `name` with one node per entry, the `prismaCloud()` extension and `prismaState()`. Each entry's key is its Service's name, so `api` above is `shop.api`, the same address as a Service provisioned in code with `provision(api, { id: 'api' })`. An entry name is letters and digits, starting with a letter: it is the Service's provision id, which takes only letters and digits, and its URL variable must start with a letter. An entry cannot be named after another entry in lower case followed by `Url` (`apiUrl` beside `api` or `Api`), or by `Variables` for a database or bucket, because Composer gives that name to the node that writes the entry's variables.

An entry can set its provision id with `id`, as `provision(node, { id })` does in code. The key then names only the URL variable. So `backend: service({ id: 'api', ... })` keeps the Service at `shop.api`, with the same App and URL, and writes `BACKEND_URL`. Renaming a key that sets `id` changes only the variable. Two entries whose Services would have the same provision id are refused when the config loads.

This `service()` is not the `service()` that `@prisma/composer` exports: that one declares a Service node and is for extension authors. Import the template one from `@prisma/composer-prisma-cloud/control`. In the same way, `config()` returns the whole `deploy` section. It is not the section's `config` field, which lists config adapters.

`service()` takes:

| Option | Meaning |
| --- | --- |
| `build` | Required. The command that builds the Service, or `null` when the Service has no build step. |
| `start` | The command that starts the built Service. It runs in a shell, so `$PORT` expands, and it must listen on the port in `PORT`. On Compute the shell is Bun's, and `node` runs Bun. A Service sets `start` or `static`, not both. |
| `static` | A folder of static files to serve, relative to the Service folder, such as Vite's `dist`. Use it in place of `start` for a site with no server of its own. |
| `install` | Required. The command that installs dependencies before the build, such as `npm ci`, or `null` when the Service has nothing to install. With `null`, the deploy refuses the Service when the Compute SDK would pick an install command for its folder. |
| `id` | The Service's provision id, letters and digits only. Defaults to the entry's key. |
| `dir` | The Service folder, relative to `prisma.config.ts`. Defaults to the folder of `prisma.config.ts`. |
| `port` | The port the Service listens on. Defaults to 3000. |

`prisma deploy` runs the install, then `build`, in each Service folder, through the Compute SDK the prisma CLI's own deploy uses. `install`, `build` and `start` run word for word. A failing command stops the deploy with the end of its output. The deploy ships what the build produced, and Compute runs `start` in it. The Compute SDK follows the imports of the server that `start` runs, so the deploy ships the Service's files and only the files of `node_modules` that the server loads. A server whose imports it cannot follow ships the whole Service folder, and a server that imports files from outside the Service folder stops the deploy. With `static`, the deploy ships only that folder, and Compute serves its files: a path that names a folder gets its `index.html`, and an unknown path gets `404.html` or, without one, `index.html`. Composer never works out an install, build or start command of its own. The build writes its output to `.prisma/` in each Service folder; add `.prisma/` to your `.gitignore`. The `destroy` operation from `@prisma/composer/control` runs the same install and build before it removes anything, so the app must build for it to remove an environment (see [Removing an app or an environment](#removing-an-app-or-an-environment)).

Under `prisma dev`, each Service's `build` runs in its folder when the session starts, and `start` is its dev server. The install does not run under `prisma dev`. A Service with `static` has no dev server: `prisma dev` runs its install and build, as a deploy does, and serves the folder. Nothing watches a template Service's folder: to pick up an edit, stop `prisma dev` and run it again.

`build` runs on your machine with your shell's environment, at deploy and under `prisma dev`. It does not see `API_URL` or the other URL variables; only the running Service does. A front end whose browser code needs another Service's URL must get it from its own server at run time. A development command different from `start`, such as `vite` for hot reload, is not supported yet.

Every Service gets every Service's URL in a variable named after the entry: the entry in upper case, followed by `_URL`. Above, both Services read `API_URL` and `WEB_URL`. An entry whose variable Prisma Cloud or Composer reserves (a Service named `database` would write `DATABASE_URL`), or two entries that would write the same variable, are refused when the config loads. Adding or removing a Service redeploys every Service, because each one receives every URL.

Composer stores these variables on each Service, not in the project. If you have set a variable with the same name in the project, such as your own `API_URL`, it stays as it is, and the app's Services read Composer's. One you set on one of the app's Services is replaced. A Service that the app does not deploy does not receive the app's variables. When you remove an entry, the next deploy removes its variables from every Service. If the entry is a database or bucket, the deploy stops first and asks whether it may delete it, with its data ([When a deploy would delete data](#when-a-deploy-would-delete-data)).

To move to code later, replace the object with a function that provisions each Service under the same id: `config('shop', ({ provision }) => { provision(api, { id: 'api' }); })`. The function form also loads the Node build extension; pass `{ extensions: [...] }` as a third argument to add others. The addresses stay the same, so each Service keeps its App and URL. Nothing sets the template variables any more, so the next deploy removes them; read another Service's URL through a typed connection instead. A database or bucket entry moves the same way: provision `rawPostgres({ name: 'database' })` or `bucket({ name: 'uploads' })` under the entry's provision id, and it keeps the same database or bucket. `rawPostgres()` takes the same `migrate` and `dir`, and runs the command the same way, with `module: import.meta.url` naming the file `dir` is relative to, as for a build; a Service written in code waits for the migration only if it depends on the database. A `variable()` entry moves as it is: provision it in the root and pass its value to the services that read it. If your code reads one of them as a platform variable, for example `variable({ name: 'API_URL' })`, set its value in the project yourself. If the environment was last deployed by a release before 0.45.0, the project still holds the value that release stored, and the deploy stops before it deletes it: deploy once without reading it, then set your own value if the environment has none. Or run the commands in the message, which delete only what Composer stored, and then set your own value if the environment has none.

### Databases and buckets

A template app can also have Prisma Postgres databases and buckets. Add them as entries beside the Services:

```ts
import { bucket, config, prismaPostgres, service } from '@prisma/composer-prisma-cloud/control';

config('shop', {
  database: prismaPostgres({ migrate: 'npx prisma db migrate --to production --db "$DATABASE_URL"' }),
  uploads: bucket(),
  api: service({ dir: './api', install: 'npm ci', build: 'npm run build', start: 'node dist/server.js' }),
});
```

Every Service reads each entry's details from variables named after the entry's key, in upper case:

| Entry | Variables |
| --- | --- |
| `prismaPostgres()` | `<KEY>_URL`, the direct connection string, and `<KEY>_URL_POOLED`, the pooled one. |
| `bucket()` | `<KEY>_ENDPOINT`, `<KEY>_BUCKET`, `<KEY>_ACCESS_KEY_ID` and `<KEY>_SECRET_ACCESS_KEY`, for any S3 client. |

A database keyed `database` writes `DATABASE_URL` and `DATABASE_URL_POOLED`, the names most code reads. Each environment gets its own database and bucket: a preview environment's start empty. Under `prisma dev` the variables point at the local Postgres and bucket emulators, which have no pooler, so `<KEY>_URL_POOLED` there is the direct string. Both entries take `id`, as `service()` does: `orders: prismaPostgres({ id: 'database' })` keeps the database at `shop.database` and writes `ORDERS_URL`. This `bucket()` is not the `bucket()` that `@prisma/composer-prisma-cloud` exports: that one declares a bucket node in code.

`prismaPostgres()` takes:

| Option | Meaning |
| --- | --- |
| `migrate` | A command that migrates the database, or a function that computes the command for each environment (below). |
| `dir` | The folder `migrate` runs in, relative to `prisma.config.ts`. Defaults to the folder of `prisma.config.ts`. |
| `id` | The database's provision id. Defaults to the entry's key. |

`migrate` runs on your machine, after the database exists and before the new version of any Service that reads the database, on every deploy; a template Service reads every template database. It gets your shell's environment with this database's connection strings over it, as `DATABASE_URL` and `DATABASE_URL_POOLED` whatever the entry's key (under `prisma dev`, both the direct string): a database keyed `orders` gives its Services `ORDERS_URL`, but its migration sees `DATABASE_URL`. It must be safe to run again, and while it runs the previous version still serves, so a migration must work with that version's code too. A failing migration stops the deploy with its whole output, each connection string and the password inside it replaced by `<hidden>`, and the previous version keeps serving. The migration does not write the connection strings to deploy state; the variables Composer sets for the template are kept there until Prisma Cloud can hold a connection on its own. Under `prisma dev` it runs when the session starts and each time `prisma dev` applies a change to `prisma.config.ts`.

With Prisma ORM 8, migrate to the ref of the environment: `prisma db migrate --to production --db "$DATABASE_URL"`. An app written in code can instead use the ORM's `postgres()` node, which runs the same migration through Composer and checks the contract before it does ([ADR-0022](../design/90-decisions/ADR-0022-data-deps-carry-a-prisma-orm-contract.md)). `migrate` runs whatever you write, including commands such as `prisma db push` that change a production database without a migration; Composer does not check it.

### Variables

A template app declares the variables its Services read whose values you set on the platform, such as an API key:

```ts
import { variable } from '@prisma/composer-prisma-cloud/control';

config('shop', {
  stripe: variable.secret({ name: 'STRIPE_KEY' }),
  api: service({ /* … */ }),
});
```

`variable({ name })` declares a plain variable and `variable.secret({ name })` a secret, the same nodes an app writes in code. Every template Service reads every declared variable, so the deploy stops before any change while one has no value, naming it and the command that sets it; `prisma dev` gives it to each Service from the `config` or `secrets` adapters (by default your shell); and setting a new value on the platform redeploys the Services at the next deploy. A declared name that another entry's variables use, such as `API_URL`, is refused when the config loads.

### Values that depend on the environment

`migrate` can be a function. It receives the environment, as an app root's body does. Compute the command from `environment.name` with `resolve()`:

```ts
import { resolve } from '@prisma/composer';

config('shop', {
  database: prismaPostgres({
    migrate: ({ environment }) =>
      resolve([environment.name], ([name]) =>
        `npx prisma db migrate --to ${name === 'dev' ? '@contract' : name === 'production' ? 'production' : 'preview'} --db "$DATABASE_URL"`,
      ),
  }),
  api: service({ /* … */ }),
});
```

Under `prisma dev` the environment is `dev`, so the example migrates the local database to the contract the commit emits. `environment.name` is a placeholder until the deploy runs, so compare it inside `resolve()`, not with `===` in the function. The entries themselves cannot depend on the environment: every environment has the same Services, databases, buckets and variables. For your own variables, set a different value per environment on the platform instead ([Platform variables](#platform-variables)).

### A project that already has a database

A template app deploys into a project that already has a database, such as the default database the Prisma Console creates with a project. Composer leaves that database alone: it is not in the config, and a `prismaPostgres()` entry always creates a new database. A config cannot point at a project's existing database yet.

A project whose default database was created through the Management API before December 2026 can hold a `DATABASE_URL` that Prisma Cloud manages itself. A `database: prismaPostgres()` entry works there too: the Services of the app read the URL of the app's database, and Prisma Cloud's variable is not changed.

## Environments

An environment is a place the app runs, and every environment has a name.
You choose it with `--environment` when you deploy. Without the flag,
`prisma deploy` deploys the environment `production`, exactly as
`--environment production` does. Each environment is a complete, isolated copy
of the app — every service, every database, its own configuration. Nothing is
shared between environments except the code:

```sh
prisma deploy                        # production
prisma deploy --environment staging  # a persistent staging environment
prisma deploy --environment pr-42    # one environment per PR
```

On Prisma Cloud, the app is a Project (named after your root module) and an
environment is a Branch of it. `production` is the Project's default Branch.
Any other name is the Branch whose `gitName` is that name, created on the
first deploy if it does not exist. A name that is the default Branch's own
name, such as `main`, is refused: it would be production under a second name.
Deploy production as `production`, or with no flag.

Re-deploying any environment is idempotent — it updates the resources in
place. An environment name must be a valid git ref name
(`git check-ref-format`); an invalid name fails with
`DEPLOY.ENVIRONMENT_INVALID`, never a silent rename.

Every node has an **address**: the app name, then the path of provision ids
down to the node (`storefront-auth.auth.database`).

Piped, `prisma deploy` writes one line per deployed entity with four tab-separated fields: the node's address, the entity kind, the entity id and its URL, which is empty for an entity without one. On Prisma Cloud the entity kind is `compute-service`, `postgres-database` or `bucket`. For example, `prisma deploy | cut -f4` prints each entity's URL, or an empty line for one without. Everything else the deploy prints, including Alchemy's progress, goes to stderr. [Piped output](running-locally.md#piped-output) gives the rules every data line follows.

A node that published no entities, such as S3 credentials, gets no line, and the deploy still exits 0. A script that needs every node uses `--json`: its result's `nodes` lists every node, including those without entities.

Services, managed Postgres databases and buckets record their address as
`logicalId` on their Branch. Console uses the same address
in the topology to find each resource and its counterpart on main. The row on a
Branch that holds a node's address is that node's resource: if a deploy is
interrupted after a resource was created but before it was recorded, the next
deploy finds the resource by its address and carries on. Destroy does not do
this: after an interrupted production deploy, deploy once more before destroying,
or the half-created resource is left behind. Existing environments
receive the address on their next deploy, without replacing the resource. Local
dev creates no platform rows.

The address is the identity, so changing it makes a different entity. Renaming a node that has no explicit provision `id`, changing its `id`, or moving it into another module creates new rows and deletes the old ones on the next deploy. For a database or a bucket, that would delete its data, so the deploy stops first and asks ([When a deploy would delete data](#when-a-deploy-would-delete-data)). Renaming a resource in the Console changes nothing.

A Compute deployment keeps the variables it was created with. Composer sends a service's variables with the request that creates its deployment, so a changed value gives the service a new deployment, and changing a variable on the platform has no effect on a deployment that is already running. Prisma Cloud stores the variables on that one service: no other service receives them. A service's input document is not an environment variable: the deploy writes it into the service's artifact, in `compute.bootstrap.json`, so it is not limited to a variable's 8 KB, and changing it gives the service a new artifact and a new deployment.

**A service can have at most 50 variables**, which is Prisma Cloud's limit. A service written in code rarely comes near it, but a template Service can, because it receives one for each Service, two for each database and four for each bucket. A deploy that would set more than 50 on one service stops before it changes any resource, with the service's address and the count. If you are adding entries, leave some of them out. If the app was already over the limit, keep it on the Composer version it uses now: there is no safe way to get it under the limit. Contact us if this affects you, because Prisma Cloud will stop accepting the branch overrides that version uses for preview environments. Do not make room with a database or bucket that is already deployed: removing its entry, or moving it to another app, means deleting it with its data, and the deploy stops until you agree to that.

Prisma Cloud also counts two things that Composer does not: the variables a deploy removes, and any variables you added to the service yourself. When those take a service over 50, Prisma Cloud refuses the service's new deployment partway through the deploy, after other resources may have changed. The deployment that was serving goes on serving, but trying again gives the same refusal. If you added variables to the service yourself, you can delete ones that no code reads any more. Make sure you have each value somewhere else first, because a deleted value cannot be recovered. Here too, do not remove a database or bucket from the app to make room.

After a deploy, each service is a Compute service in the Project; its public
URL is its service endpoint domain — printed when the deploy finishes, and
also shown in the Console.

The graph is the same in every environment; only configuration may differ.
To compute a value from the environment's name, use `resolve()` over
`environment.name`, as [Values that differ per environment](building-an-app.md#values-that-differ-per-environment)
describes.

## What a deploy prints

While it runs, a deploy prints each step as it starts and when it finishes,
with how long it took:

```
▸ load config and app
✔ load config and app (1.1s)
▸ assemble services
▸ assemble web
✔ assemble web (3m 42s)
✔ assemble services (3m 42s)
▸ connect to project and branch
✔ connect to project and branch (2.0s)
▸ check environment variables
✔ check environment variables (38.2s)
▸ plan and apply
✔ plan and apply (1m 31s)
▸ record result
✔ record result (10.3s)
web: https://uvw.ewr.prisma.build
✔ Deployed storefront-auth to production in 6m 5s.
```

Assembling is one step per service. A Node service with
`dependencies: 'external'` can take minutes here, because its runtime
dependencies are traced and copied into the deploy artifact (see
[Building an app § Builds](building-an-app.md#builds)).
Inside `plan and apply`, each resource the deploy engine creates, updates or deletes is a step of its own, such as `▸ creating storefront-auth.web` and `✔ created storefront-auth.web (12.0s)`, and the engine's log lines print between them.
The last line is the whole deploy, from start to finish.

With `--json`, each step is a `step-started` and a `step-finished` line on stdout, followed by an `endpoint` line per public URL and the `result` line. A `step-finished` line carries `data.durationMs`. An assemble step's `data` also holds whatever the service's build adapter reports, and the `check environment variables` step's `data` holds `checked` and `unset`, how many platform variables it checked and how many have no value. When some have no value and no service needs them, a `message` line follows the step, whose `data.unset` lists each one with its readers and commands ([Platform variables](#platform-variables)). The build adapter's fields vary by adapter, so read them as information, not as a stable format. The stream starts with a `start` line and ends with the `result` line, whose envelope's `result` is `{ app: { name }, environment, nodes: [{ address, entities: [{ kind, id, url?, details? }] }], durationMs }`, with `durationMs` the whole deploy's. Each platform variable with no value is a warning in the envelope's `diagnostics`, with the code `DEPLOY.PLATFORM_VARIABLE_UNSET`, the variable's `name` and `readers` in `meta`, and each command that sets it as a next action.

`Ctrl-C` or SIGTERM stops a deploy. It ends with `CLI.ABORTED` and exit status 130 (143 for SIGTERM), and its `diagnostics` hold `DEPLOY.INTERRUPTED`, whose next action is to deploy again. Resources it had already changed stay as they are.

A deploy ends by printing your app's own topology — the names you authored,
what each one became on the platform, and the public URLs:

```
storefront-auth
├─ auth
│  └─ api   compute-service cps_abc123
│           https://xyz.ewr.prisma.build
├─ db       postgres-database db_def456
└─ web      compute-service cps_ghi789
            https://uvw.ewr.prisma.build
```

The tree is your module structure: `storefront-auth.auth.api` is the `api`
service inside the `auth` module. Under each name is the platform resource it became and its id
— the thing to search for in the Console when you need it.

**A URL appears only where the address is genuinely public.** A Compute
service prints one because its endpoint is reachable. A database never does:
it has a connection string, not a public endpoint, and printing it in a
terminal would be the wrong thing in both directions. Nothing that reports a
URL here is a secret, and nothing secret is reported here at all — an
`s3-credentials` node, whose whole product is a key pair, prints no resource
line for that reason.

A node that deployed but published nothing reportable is still listed, marked
`(no entities reported)`, so a node is never silently missing from the tree.

### When a deploy would delete data

A deploy never deletes a database or a bucket unless you name it. When the plan would delete one, the deploy stops before it changes any resource, in every environment:

```text
✘ [CLI.CONSENT_REQUIRED] This deploy would delete a database and all its data, so it stopped before changing any resource (environment: production):
- database shop.catalog (db_123)

The code of this deploy has no entry at the address shop.catalog. …
```

This happens when you rename a database or bucket in the code, move it into another module or take it out, when you deploy the wrong folder, repository or branch to the environment, when another app in the workspace already has the app's name, and when a changed setting would replace the database. At any other address the deploy creates a new, empty database. Composer can't move data.

**To keep the data** when you renamed an entry, keep the new name and give the entry its old id. An address joins the app's name, any modules, and the entry's id, or its name or key if it has no id:

```ts
// in a config() object: the key changed from `catalog` to `products`
products: prismaPostgres({ id: 'catalog' }),

// with provision()
provision(rawPostgres({ name: 'products' }), { id: 'catalog' });
```

If you renamed a module, give the module its old id, not the database in it. `storage()` and `email()` are modules with a database of their own, so a renamed `storage()` keeps its database `shop.storage.db` with `provision(storage(), { id: 'storage' })`. An entry that you moved to another module, or removed by mistake, goes back where it was. If you deployed the wrong folder, repository or branch to this environment, deploy the right one. If another app already has the name, and the database belongs to that app, give this one another name: change it in its code, or pass `--name`.

**To delete the data for good**, the owner of the data has to agree first; a coding agent asks them. Then run the `prisma deploy … --delete …` command that the message prints. Change it only where it has a placeholder in angle brackets, such as `<environment>`: the message says what goes there. Without `--environment` it would deploy to production, where the same address holds other data. For example:

```bash
prisma deploy --environment staging --delete shop.catalog
```

This is a full deploy: it deploys everything in your checkout, so use the version you want live, with the settings your CI gives it.

In a terminal, `prisma deploy` asks instead, one question for each, and you answer `delete`. Enter and `--yes` don't answer it.

- **A flag that names something the deploy would not delete** fails with `CLI.CONSENT_UNUSED`, before anything is deployed. So don't leave `--delete` in a CI workflow: the run after the deletion fails. In CI, a deploy that needs it fails with `CLI.CONSENT_REQUIRED`; run the command it prints once, from a checkout on your own computer.
- **For more than ten,** the message lists the first ten and the command ends in `--delete <address>`. Run the same deploy with `--json` and without `--delete` to get all of them, under `error.meta.unanswered`, and write one `--delete` with each `subject`.
- **If a deploy deleted the database and then failed**, repeat it without the flag.
- **[Delete Protection](https://www.prisma.io/docs/console/delete-protection)**, a setting of the project in the Console, blocks deletions on the production, default and pinned branches, whether by `--delete` or by a printed delete command. If the owner agrees, turn **Data** off before you deploy, and on again afterwards. If a deploy already failed with "This resource is on a protected branch", the new version is live. When the error names a database or bucket, that one is still there: turn **Data** off and run the same command again, with its flag. When it names only a service or a URL, turn **Availability** off, and repeat without the flag unless the deploy asks again.
- **A hosted build can't be given a flag.** Put the address back and push, or run the printed command from a checkout. Without a checkout, and when the owner agrees, run the printed delete command and start the build again. It deletes the database or bucket at once, while the running app may still use it.
- **An unfinished deploy can leave a second database or bucket behind,** and a later deploy asks about it. The flag then has its id as well: `--delete shop.catalog:db_100`. It can be the one with your data, and the running app may still use it, so agree only when you know that it doesn't. If you can't tell, treat it as in use and send the message to Prisma support. The deploy doesn't ask about a database replacement that an earlier version left unfinished in Prisma Cloud's own deploy state. It goes on with the live database and [prints a warning](#upgrading-to-databases-that-keep-their-region).
- **Event streams** are stored in the bucket or database you give `streams()`. Losing that asks.
- **Services, variables and access keys** hold no data, so a deploy deletes them without asking. That includes the secrets Composer generates: when you move or rename the `auth()` module, its service gets new ones, so everybody is signed out and stored signing keys can't be read any more.
- **`destroy` and `prisma dev` don't ask.** `destroy` deletes everything in the environment you name.

**`DEPLOY.LIVE_DATA_AT_RISK`** is different. The deploy would delete a database the app still uses, and no flag allows it. Nothing was changed, and the app keeps running. Don't delete anything by hand and don't deploy with another version of Composer. If the message names a changed setting, undo that change. Otherwise the deploy's record of the environment is wrong: send the message to Prisma support, or, if you keep the deploy state in a store of your own, correct the row that the message names.

### A public URL whose hostname is not serving yet

A deploy with a [named hostname](building-an-app.md#making-a-service-public) succeeds before the hostname's DNS records exist. The hostname is then pending: it has no URL in the report, and the deploy prints a warning for it with every record still to publish and the page to check it on:

```text
shop.site: shop.com is pending, waiting on ownershipVerified.
  Publish these DNS records at your DNS host:
    TXT    _prisma-verification.shop.com  prisma-verification=…
    CNAME  shop.com                       switchboard.ewr.prisma.build
  Then press Check once at https://console.prisma.io/…
  This is as of the last change this deploy made to it; its page shows the current state.
```

When nothing is left to publish, for example while the certificate is issued, the warning says what the hostname waits on and points at its page instead.

Publish the records at your DNS host, then press Check once on that page. The platform looks the records up, and the hostname goes live a few minutes later, once its certificate is issued. You do not need to deploy again. A hostname whose zone apex cannot have a CNAME, such as `shop.com` at some DNS hosts, can publish it as an ALIAS, ANAME or flattened CNAME.

The report shows the hostname as it was when the deploy last changed it. A redeploy that changes nothing does not look again, so it can still say `pending` for a hostname that has gone live. The page in the Console, and [`prisma deploy list`](#listing-what-is-deployed), show the current state. With `--json`, the public URL's entity in `summary` carries the same values in its `details`: `hostname`, `status`, `firstUnmetCondition`, `setupUrl` and one `<TYPE> <name>` entry per record.

**If you're wondering where the JSON went:** deploys used to end with a raw
`{ outputs: {} }` blob from the underlying deploy engine — always empty, never
about your app. It's gone, replaced by the tree above. Nothing you can
configure printed it and nothing depended on it.

## Platform variables

A platform variable is a variable on Prisma Cloud that a service reads by name at boot. Your app root declares each one with a node, `variable({ name })` for a plain value or `variable.secret({ name })` for a secret, and passes its value to the services that read it ([Building an app § Platform variables](building-an-app.md#platform-variables)):

```ts
export default appRoot('shop', ({ provision }) => {
  const apiKey = provision(variable.secret({ name: 'EMAIL_API_KEY' }));
  provision(emailService, { input: { apiKey } });
});
```

You set its value on the platform as text. A variable declared with a `schema`, such as `variable({ name: 'SMTP_PORT', schema: type('number') })`, is decoded and validated when the service boots, not when you deploy: a text that does not fit fails the service at boot, the deploy still succeeds, and the error is in `prisma service logs <service>` ([Building an app § A typed platform variable](building-an-app.md#a-typed-platform-variable)). The node creates nothing: the deploy report has no line for it. The deploy does not copy a value from `.env` or your shell to the platform, because that could push a local value into a remote environment by accident, and today it creates, changes and deletes no platform variable.

Prisma Cloud keeps a project's variables in **variable groups**. Every project has a `production` group, which the `production` environment normally receives, and a `preview` group, which every other environment receives unless you add a [group of its own](#give-an-environment-its-own-values). Set a variable in either with the `prisma` CLI:

```sh
# production
prisma project variable add 'EMAIL_API_KEY=<value>' --project '<project id>' --group production
# every environment that receives the preview group
prisma project variable add 'EMAIL_API_KEY=<value>' --project '<project id>' --group preview
```

`update`, `list` and `delete` take the same flags. A new environment receives its group's variables without any setup.

The platform copies the variables into a deployment when it creates it. A value you change reaches a service at its next deploy, and that deploy replaces exactly the services that read the variable.

### Give an environment its own values

To give `staging` other values than your other preview environments, add a custom variable group whose rule matches its branch. The branch of an environment other than `production` has the environment's name.

1. Create the group with a rule that matches no branch yet. The group takes effect as soon as its rule matches a branch, so fill it first.

   ```sh
   prisma project variable group create staging --equals not-in-use --project '<project id>'
   ```

2. Add **every** variable the app needs to the group, also the ones whose value is the same as in `preview`. Groups do not combine: an environment that receives this group receives nothing from `preview`. `prisma project variable list --group preview --project '<project id>'` lists the names to compare with.

   ```sh
   prisma project variable add 'EMAIL_API_KEY=<value>' --project '<project id>' --group staging
   ```

   `--file <path>` in place of the assignment adds every variable in a dotenv file.

3. Change the rule to the branch name `staging`:

   ```sh
   prisma project variable group update staging --equals staging --project '<project id>'
   ```

   `--starts-with pr-` in place of `--equals` matches every branch name that starts with `pr-`, which gives all those environments this one group.

4. Run `prisma deploy --environment staging`. It replaces the services that read a changed variable. It stops if a variable a service needs is not in the group. If an optional one is missing, it only warns. It says nothing about a variable that the code reads from `process.env` and the app does not declare.

You can do the same on the project's Variables page in the Prisma Console.

From then on, a variable you add to `preview` has to be added to this group as well.

When several custom groups match a branch, an exact name wins over the start of one, and a longer start wins over a shorter one. `production` normally receives the `production` group. The exception is a project whose default branch has the preview role: it receives what any preview branch does, and the deploy's messages name that group.

**To see what an environment receives** once it has been deployed, run `prisma project variable list --branch staging --project '<project id>'`. It names the group the branch receives, and each variable with where it comes from. No command shows a stored value.

**To give one service its own value**, for example another `STRIPE_KEY` for `billing`, declare a second variable such as `BILLING_STRIPE_KEY` in the app and pass it to `billing`. Set it in every group the app's environments receive.

Don't add branch overrides, the older way to give one environment its own value, because Prisma Cloud is removing them. An override you already have still applies, in a custom group too, and is used before the group's value.

### What the deploy checks

The `check environment variables` step asks Prisma Cloud which variables the environment's branch receives, and checks every platform variable the app reads against the answer, before any service or database is created. It reads whether a value exists, never the value. A variable set on a single service does not count, because that service has it on that one branch only. If Prisma Cloud does not answer with the whole list, the deploy stops and names the call and the branch that failed.

- **A variable a service needs that has no value fails the deploy.** Whether a service needs it is decided by the service's input schema: the deploy leaves the variable out and validates the input. A required field fails; an optional one does not.

  ```text
  Deploy failed. 1 platform variable a service needs has no value:
    - EMAIL_API_KEY  (read by service "shop.email", field "apiKey")

  Set it on the platform, then deploy again:
    - prisma project variable add 'EMAIL_API_KEY=<value>' --project 'proj_…' --group 'preview'
  ```

  The command sets the variable in the group the environment receives, which can be a custom group. The error then lists the other variables with no value, which no service needs, so you can set them at the same time.
- **A variable nothing needs that has no value is listed, and the deploy goes on.** The list prints right after the step:

  ```text
  ✔ check environment variables (1.2s)
  Platform variables with no value:
    - STRIPE_WEBHOOK_SECRET  (read by service "shop.billing", field "webhookSecret")
      prisma project variable add 'STRIPE_WEBHOOK_SECRET=<value>' --project 'proj_…' --group 'production'
  ```

  The deploy ends with one warning for each, `DEPLOY.PLATFORM_VARIABLE_UNSET`, which says who reads it and gives the command that sets it:

  ```text
  ⚠ [DEPLOY.PLATFORM_VARIABLE_UNSET] The platform variable STRIPE_WEBHOOK_SECRET has no value.
    why: It is read by service "shop.billing", field "webhookSecret".
  → Set STRIPE_WEBHOOK_SECRET: prisma project variable add 'STRIPE_WEBHOOK_SECRET=<value>' --project 'proj_…' --group 'production'
  ```

  The service starts without that field, and its schema decides what that means. A platform variable node that no service reads is listed the same way, once, named by its node: `named by resource "shop.emailFrom", read by no service`. That includes a secret that a module receives and passes to no service.
- **A variable Prisma Cloud manages itself** (`isManagedBySystem`) fails the deploy, naming it. Rename it in your app.

A new app's first deploy creates its project, then stops at this step if a service needs a variable, and says how to set each one, with the new project's id. Set the variables and deploy again.

At boot, an unset or empty variable leaves its field out of the service's input, and the service's schema decides. A service whose schema refuses the input fails at boot, and the error ends with the names of the variables that had no value. **Prisma Cloud still reports a service that fails at boot as running, and the deploy promotes it**, so the deploy succeeds; the error is in `prisma service logs <service> --project <project id>`.

Every deployment on Prisma Cloud receives every platform variable its environment receives, including the ones another service reads. Under `prisma dev` each service receives only its own.

### `.env` files are not uploaded

`.env` files hold the values for your own computer, so the deploy does not upload them. The live app gets its settings from your root's input and from the variables set on Prisma Cloud. If you list `dotenv()` in `config`, the deploy still reads `.env` for the root's input ([Values from outside the code](building-an-app.md#values-from-outside-the-code)).

Every file named `.env`, or whose name starts with `.env.`, stays out of the upload, wherever it is in your build output. That includes a committed `.env.production`, the copies that `next build` puts in its standalone output, and files in `node_modules`. It holds for `nextjs()`, `node()` and template Services. Values the build has already written into its output, such as `NEXT_PUBLIC_*`, ship with it.

Declare the variables a service needs ([Building an app § Platform variables](building-an-app.md#platform-variables)), and the deploy checks that the environment has them. For a database, declare the database: `DATABASE_URL` is a reserved name. The deploy cannot check a variable that your code reads from `process.env` and the app does not declare.

### Names

A name is an upper-case letter followed by upper-case letters, digits and underscores, such as `STRIPE_SECRET_KEY`. These names are reserved: any name starting with `COMPOSER_`, `DATABASE_URL`, `DATABASE_URL_POOLED`, `PORT`, `PATH` and `HOME`. Each name is declared by one node: two nodes with one name fail, naming both addresses. A name has one meaning in an app: a platform variable and a field `X` of your root's input cannot share it. Each of these fails before anything is created, naming the variable and both places.

## Listing what is deployed

`prisma deploy list` shows every node the app has deployed in an environment,
and the platform resources each one has now, named as `prisma deploy` names
them, with the URL of a service or of a public URL that serves. It reads what is
on the platform, so its resources can differ from what the last deploy reported:
`prisma deploy` also reports a public URL served at its service's `prisma.build`
hostname as a resource of its own, and a resource deleted by hand is missing
here. It reads the environment on Prisma Cloud, so it works from any machine and
does not need the terminal that ran the deploy:

```
$ prisma deploy list --environment pr-42
Address                          Kind      Deployed
storefront-auth                  module    project proj_avmiqutogcve9ojwdfb8l28z
storefront-auth.auth             module    —
storefront-auth.auth.database    database  postgres-database db_p93c9pzn1k75bdmbgtuazav4
storefront-auth.auth.service     service   compute-service cps_p2wu05hfr90sknm62mk4n1ke https://p2wu05hfr90sknm62mk4n1ke.ewr.prisma.build
storefront-auth.storefront       service   compute-service cps_uihnu0asxk2mr4csj736tai7 https://uihnu0asxk2mr4csj736tai7.ewr.prisma.build
```

Without `--environment` it lists `production`. It finds the app by the name of the
entry's root module, so run it where you run `prisma deploy`, or pass
`--name` and `--entry` as you would to `prisma deploy`.

The root deployed to the Project. A module deployed to nothing, and
nor does a resource with no row of its own on the platform, such as S3
credentials.

A public URL with a named hostname lists its custom domain, the platform's record for the hostname, as `public-url <id>`, the same resource `prisma deploy` reports. Its URL is `https://<hostname>` once the hostname serves. While it is pending it has no URL, and a Note column lists the records still to publish and the page to press Check on, or, with nothing left to publish, what it waits on and its page. A public URL with no custom domain has the note "No custom domain on this Branch has this address yet.": one served at its service's `prisma.build` hostname has none, and one an earlier Composer version deployed gets one on its next deploy. If the Branch's custom domains cannot be read, every other node is still listed, and each public URL's note says why. The list is the topology the last deploy recorded: if that
deploy stopped before a node's resource was created, the node is listed
with nothing deployed.

It fails with `DEPLOY.TARGET_NOT_FOUND` when the environment has nothing
deployed, and with `DEPLOY.ENVIRONMENT_INVALID` when the environment name is
not a valid git ref name. Piped, it writes one line per platform resource, as `prisma deploy` does: the node's address, the resource's kind, its id and its URL, which is empty for a resource without one. A node with nothing on the platform gets no line. With `--json` the result is `{ nodes: [{ address, kind, entities: [{ kind, id, url?, details? }], note? }] }`. A node's `kind` is `module`, `service`, `database`, `bucket`, `public-url` or another resource's type, and a node with nothing on the platform has `entities: []`. A public URL's entity has the `details` `prisma deploy` reports for it: `hostname`, `status` and, while pending, what is still to do. `note` is the Note column's text, written for people. `prisma deploy list` needs a `prisma` CLI release that includes it;
8.0.0-rc.26 does not.

### Using an address with platform commands

A platform command whose subject is a project, service, database or bucket
takes `@<environment>:<address>` in place of the platform ID. Without an
environment, the address means production:

```bash
prisma service logs @pr-42:storefront-auth.auth.service
prisma postgres delete @storefront-auth.auth.database --confirm @storefront-auth.auth.database
```

The command finds the row whose `logicalId` is the address, then acts exactly
as it does when given the ID. Deleting a service, database or bucket this way
leaves the deploy state alone, so the next deploy recreates it. Deleting the
Project removes the deploy state with it, as described below. This needs a `prisma` CLI release
newer than 8.0.0-rc.28.

## Removing an app or an environment

To remove an app with every environment, delete its Project. Its id is in the
`id` column of `prisma project list`:

```bash
prisma project list
prisma project delete proj_123 --confirm proj_123
prisma project list    # the app is gone
```

This works while the app's services are running, and removes every
environment, its resources and its deploy state.

To remove one environment and keep the rest, call the `destroy` operation from
`@prisma/composer/control` in a script, run from the directory you deploy
from. It refuses to guess: `environment` is required, even for production,
which is `environment: 'production'`. A call without it fails with
`DEPLOY.ENVIRONMENT_REQUIRED`.

```ts
// destroy-staging.ts
import { fileURLToPath } from 'node:url';
import { destroy } from '@prisma/composer/control';
import prismaConfig from './prisma.config.ts';

const result = await destroy({
  environment: 'staging', // or 'production'
  config: {
    value: prismaConfig.deploy ?? prismaConfig.composer,
    file: fileURLToPath(new URL('./prisma.config.ts', import.meta.url)),
  },
});
if (!result.ok) {
  console.error(result.failure.message);
  process.exitCode = 1;
}
```

Run it with the two variables under [Credentials](#credentials) set, for
example `bun destroy-staging.ts`, or `node destroy-staging.ts` on a supported Node.js release (22.18 or newer on the 22 line, 24.11 or newer on the 24 line, or 26 or newer). A `prisma auth login` session is not used.

The three teardown shapes differ in what happens to state. Destroying any environment other than production removes its resources, then deletes its Branch — and the Branch takes the environment's deploy state with it. Destroying **production** removes the resources and empties production's deploy state as it goes, but the production Branch survives, so an emptied state scope remains until the Project itself is removed. Deleting the **Project** (below, or from the Console) removes every Branch and all state in one stroke. Destroy never creates: tearing down an environment that was never deployed fails with "nothing deployed" rather than provisioning one first.

Destroying production also removes the app's Project, so hand-run stacks don't pile up as empty Projects in your workspace. Deleting a Project deletes everything in it, so the Project is left in place when it still holds an app, a database or a bucket: another environment's resources, or something created outside the deploy, such as a database you made in the Console. Removing the Project deletes every variable on the platform set on it, platform variables included, so set them again after the next deploy creates the Project.

## CI

Nothing is CI-specific — set `PRISMA_SERVICE_TOKEN` and `PRISMA_WORKSPACE_ID`
as CI secrets, build, and run the same commands. The per-PR environment
pattern: on push, run `prisma deploy --environment "pr-$PR_NUMBER"`; on
close, run a script like the one under [Removing an app or an environment](#removing-an-app-or-an-environment)
that passes that name, `environment: 'pr-42'` for PR 42.

A deploy that would delete a database or bucket fails in CI, in every environment, a preview included. See [When a deploy would delete data](#when-a-deploy-would-delete-data).

One extra: if your app declares platform variables (see [Building an app § Platform variables](building-an-app.md#platform-variables)), they live on the platform, and CI does not supply them. Set each one once with `--group preview`, and every new `pr-42` environment reads it. If the pull request environments need other values than your other previews, add a [custom group](#give-an-environment-its-own-values) for branch names that start with `pr-`. A variable a service needs that has no value fails the deploy, naming it. A root input field is different: the deploy reads it from the app configuration on every deploy, so CI exports it, or commits it in `.env.<environment>` and lists `dotenv()`, every time.

An ORM database migrates to its `targetRef` on every deploy ([Building an app § `postgres()`](building-an-app.md#postgres--a-prisma-orm-typed-database)). A `targetRef` computed as the environment's name needs a ref file for every environment it deploys, so per-PR environments need one rule for all of them, such as `name.startsWith('pr-') ? 'preview' : name` with a committed `migrations/app/refs/preview.json`, or `'@contract'` to migrate each preview to the contract the pull request emits. A deploy to an environment with no ref file fails with the ORM's `MIGRATION.UNKNOWN_REF`. So before the first deploy to a new environment name, commit its ref. From the directory of the `prisma.config.ts` that names the migrations, run `prisma migration ref set <environment> <migration directory>`, naming the newest migration the environment should reach, or `prisma migration ref set <environment> production` to point it at the same contract as production. Either way the new ref declares no policies. If you copy another environment's file instead, such as `migrations/app/refs/production.json`, you also copy its policies; check that they suit the new environment ([When a deploy refuses a ref's policies](#when-a-deploy-refuses-a-refs-policies)).

A root's input can come from a committed `.env.<environment>` file per environment ([Values from outside the code](building-an-app.md#values-from-outside-the-code)). Keep secrets out of committed files: put them in CI's secret store and keep `environmentVariables()` in `secrets`.

### The run report

`prisma deploy --report <path>`, or `PRISMA_COMPOSER_REPORT_FILE`, writes the deploy's outcome to a JSON file, the run report, for a tool such as a pull-request comment that reads a deploy instead of watching it. A relative path resolves against the directory the deploy runs in. Once the deploy has started, it is written whether the deploy succeeds or fails, including when it fails on a defect. It is not written when `prisma` refuses the command before the deploy starts, for an invalid flag, an invalid `deploy` section or missing credentials; the command's own error says why. Its JSON Schema is `@prisma/composer-cli/cli/run-report.schema.json`:

```json
{
  "version": 3,
  "outcome": "failed",
  "environment": "pr-42",
  "nodes": [],
  "failure": {
    "code": "DEPLOY.ENGINE_FAILED",
    "severity": "error",
    "summary": "Alchemy could not deploy the app. …",
    "nextActions": [],
    "meta": { "reasons": [] },
    "docsUrl": "https://www.prisma.io/docs/cli/error-reference/DEPLOY.ENGINE_FAILED"
  }
}
```

- `version` is `3`. It changes when a change would break a reader of the current shape.
- `outcome` is `succeeded` or `failed`.
- `app` is `{ name }`. It is absent when the deploy failed before it knew what it deployed.
- `environment` is the environment deployed to.
- `nodes` lists every node with its `address` and `entities`, each `{ kind, id, url?, details? }`, as `prisma deploy --json` gives them. It is empty when the deploy failed.
- `failure` is absent when the deploy succeeded. Otherwise it is the deploy's error as `prisma` prints a diagnostic: `code`, `severity`, `summary`, `nextActions` and `docsUrl`, and `why`, `where` and `meta` when they are present. A failed converge's errors are in `meta.reasons`.

When a deploy succeeds but its run report cannot be written, `prisma deploy` still completes with `"ok": true` and the deploy's full result, exits with status 4, and reports `DEPLOY.REPORT_UNWRITABLE` as an `error` in the envelope's `diagnostics`. The app is live, so a script must not retry or roll back; a tool waiting for the file will not find it, so fix the path and deploy again for the report. A deploy that failed keeps its own error, and `DEPLOY.REPORT_UNWRITABLE` is beside it in the envelope's `diagnostics`.

A deploy that fails on a defect, a bug in Composer or an extension rather than a failure it can name, writes `DEPLOY.UNEXPECTED` into the run report, while `prisma deploy` reports the same run as `CLI.INTERNAL_ERROR` with exit status 1. If the run report cannot be written in that case either, nothing in the envelope says so: the engine reports a defect as a bug, with no diagnostics beside it.

## When a deploy refuses a ref's policies

A ref can declare policies for the database it targets: which ways of changing it are allowed, and what data loss or access widening a migration may cause. When the ref's policies differ from the ones the database has, every deploy of that environment fails with the ORM's `MIGRATION.POLICY_MISMATCH` and changes nothing, schema migrations included. A new database has the ORM's default policies, so a ref that declares others fails the database's first deploy the same way.

A deploy never changes a database's policies, and Composer has no setting that lets it. Whether the database takes the ref's policies is a decision for whoever administers the database. If they decide it should, they apply them by hand, once, from the app's directory:

```bash
prisma db migrate --to <ref> --permit-policy-change --db <url>
```

The next deploy then proceeds. If the ref is wrong instead, change the ref to match the database and commit it. A ref's policies are the `policies` field of its file, `migrations/app/refs/<ref>.json`; `prisma migration ref policy show <ref>` prints them, and `prisma migration ref policy set <ref>` changes them, for example `prisma migration ref policy set production --change migrate`.

The `prisma db migrate --permit-policy-change` command above does more than record the policies: it also applies every migration the ref's contract still needs. They run from the checkout the command runs in, and outside a deploy's ordering, in which a service starts only after its database's migration, so the code already deployed runs against the new schema until the next deploy. Run it from the merged commit. A team that wants its deploys to do all the schema work ships a change to a ref's policies in its own pull request, apart from a change to the contract.

The database's URL is not printed by a deploy. Copy the connection string from the Prisma Console: the app's Project for `production`, and the Branch named after the environment for any other environment. Or create a connection of its own from the app's directory: `prisma postgres connection create @<environment>:<address> --name <name> --json`, with `<address>` the database's address, such as `@preview:shop.database`, or `@shop.database` for `production`. Its output holds the new connection string, a secret shown exactly once, so keep it out of logs and shared terminals. For a local database, run `prisma dev url <address>` while `prisma dev` runs, with `<address>` the database's address, such as `shop.database`; it prints the connection string.

## When a deploy stops on a missing connection value

A dependency's connection declares the values it needs, by name. The node on
the other end of the wire has to supply them. When one doesn't, the deploy
stops and names the edge rather than standing the app up:

```
Connection input "shop.auth.db" declares param "url", but its producer "shop.db" did not
supply it — the producer's outputs carry [host]. Add "url" to the outputs the
producer returns from its lowering, or declare the param optional on the
connection.
```

Two fixes, and which is right depends on whether the value is genuinely
required:

- **The producer should be supplying it** — add the name to what the producer
  returns. This is the common case: the two sides drifted, usually a rename on
  one end only.
- **Absent is legitimate** — declare the param `optional` on the connection.
  The consumer then reads it as `undefined`, which is what it was already
  receiving.

**Why an app you didn't touch can start failing this.** It used to deploy. The
missing value reached the consumer as `undefined`, was written into its
environment, and broke at *that service's* boot — so the crash surfaced in the
service that read the value, not the one that failed to supply it, and the
stack trace pointed at the wrong end of the wire. The deploy now refuses up
front. Nothing about your app got worse; the same mistake now reports itself
where it was made, before anything is provisioned.

You'll only meet this if you wrote the connection or the extension on one side
of the wire — every block that ships with the framework supplies what it
declares.

## When prisma.config.ts fails on an effect version conflict

alchemy, the deploy engine Composer drives, needs the exact `effect` version
`@prisma/composer` pins. The extensions in your `deploy` section import
alchemy, so when your installed tree gives alchemy a different `effect`,
evaluating `prisma.config.ts` fails before any command runs:

```text
CLI.CONFIG_UNREADABLE  /path/to/prisma.config.ts could not be evaluated:
Schema.TaggedError is not a function
```

The message after the colon is the module error from inside alchemy, and it
varies with the versions involved. This happens when your app, or another
dependency of it, pins a different `effect` than `@prisma/composer` does and
your package manager hoists that copy where alchemy resolves it. npm allows
this with only a warning. A plain Composer app never hits it:
`@prisma/composer` and `@prisma/composer-prisma-cloud` pin every
`effect`-family package alchemy would otherwise float, so a fresh install
resolves a single `effect`.

The fix is to use the same `effect` as Composer. Match your own `effect`
dependency to `@prisma/composer`'s exact pin (see its `dependencies.effect`),
or, when a dependency you cannot change pins another version, force
Composer's. `<pin>` below stands for that exact version (`4.1.0` at the time of
writing). With npm, in your app's `package.json`:

```json
"overrides": {
  "effect": "<pin>"
}
```

With pnpm 11 and later, in `pnpm-workspace.yaml` (pnpm 11 ignores the
`pnpm` field of `package.json`):

```yaml
overrides:
  effect: <pin>
```

With pnpm 10 and earlier, nest the npm block under
`"pnpm": { "overrides": ... }` in `package.json`. With Yarn, the
`package.json` block is `resolutions`.

Reinstall afterwards — the setting only takes effect when the tree is rebuilt.

## Production behavior

What deployed apps actually run into, and what to do about it:

- **Compute scales to zero, and idle database connections get closed.** A
  long-lived client that treats a dropped connection as fatal will crash-loop
  through 502s. Keep the pool small and reconnect-friendly, and don't let an
  async error kill the process:

  ```ts
  const sql = new SQL({ url: db.url, max: 1, idleTimeout: 10 });
  process.on('uncaughtException', (err) => console.error('uncaughtException', err));
  process.on('unhandledRejection', (err) => console.error('unhandledRejection', err));
  ```

- **Bind `0.0.0.0`, not loopback.** Compute routes external HTTP to the VM; a
  `localhost` listener is unreachable from outside.
- **A deployed `/rpc/<method>` returns `401` to you.** RPC calls are
  authenticated for you, and your `curl` isn't one of the services the app
  connected to it — so it's turned away, and a provider with no consumers turns
  away everyone. Reach it through a consumer instead.
- **The `COMPOSER_*` variables on your services belong to the deploy.** Ports, connection settings, generated values and service keys all land there, each on the service that reads it. A deploy that creates a new deployment sets them again and removes the ones the app no longer uses, so a change made by hand doesn't survive, and a `COMPOSER_` variable you add is deleted. A variable you add to the service under any other name is left alone, unless your app uses the same name for a template variable. A service's input document is not among them: it travels in the service's artifact.
- **Calls into a sleeping service can get `ECONNRESET`** while it cold-starts.
  Retry them.
- **The `cron` scheduler stays awake on purpose.** It holds Compute's
  keep-awake guard for its whole lifetime, so it never scales to zero: one warm
  instance per app is the cost of the clock. Every other service, the runner
  included, sleeps as usual.
- **A `cron` run can be lost or happen twice.** A run that keeps failing is lost until the job's next time, and a job that takes more than about a minute needs care. [Missed and repeated runs](building-an-app.md#missed-and-repeated-runs) says when, and what to do.
- **Streaming responses don't stream.** The platform's HTTP front door (the
  ingress) buffers a response until it completes, so an open SSE tail
  delivers nothing and times out at 60s. Don't build on streamed HTTP
  responses.
- **Changing a serving hostname checks the new one's DNS from the deploy machine.** Before it changes the hostname of a public URL that serves, the deploy asks the new hostname's authoritative nameservers for its records and reads the workspace's domain ownerships. If the new hostname cannot be shown to serve yet, the deploy fails and leaves the public URL unchanged, names both hostnames and the records to publish, and the old hostname keeps serving. Other changes in the same deploy, such as a new deployment of a service, may already have been made. If the deploy machine cannot reach the nameservers, the deploy fails the same way and says the records could not be checked. A new hostname needs no DNS check: it deploys pending.
- **A deploy with a token limited to one project cannot change a serving hostname.** That check reads the workspace's domain ownerships, which needs workspace access. Creating a public URL, and every other change, works with such a token.
- **Each hostname leaves a domain ownership in the workspace.** The deploy asks the platform to create one for a new hostname when none covers it. It belongs to the workspace, not the app: it shows on the workspace's Domains page, destroying the environment leaves it, and only a workspace admin can delete it.
- **Errors name the record RoutingUrl.** The platform's API calls a custom domain a RoutingUrl, and errors that come from the platform or from the resource that manages it use that name, for example `RoutingUrlHostnameTaken` and `RoutingUrlQuotaExceeded`.
- **Platform limits on hostnames.** A service can have at most 3 hostnames; a deploy that declares a fourth fails with the platform's `RoutingUrlQuotaExceeded`. A workspace can order about 10 new certificates an hour, counting every new hostname and every hostname change. Above that, a hostname stays pending, and it continues on its own once the limit resets; count CI runs that create preview environments with hostnames.
- **Don't name production's hostname in another environment.** A preview that names it deploys and reports the hostname in use, and production keeps serving. But if production then changes or removes that hostname, the platform can hand it to the preview, which then serves the preview's code there.
- **Next.js: pages that call `service.load()` need
  `export const dynamic = 'force-dynamic'`.** The runtime environment doesn't
  exist at build time, and Next won't re-read it for prerendered routes.

When something misbehaves in ways these don't explain, check
[`gotchas.md`](../../gotchas.md) at the repo root — the catalogue of platform
footguns with diagnoses, kept current as we hit them.

## Upgrading to deploys that ask before deleting data

A deploy that would delete a database or a bucket now stops before it changes any resource, and goes on only when you name it with `--delete <address>` ([When a deploy would delete data](#when-a-deploy-would-delete-data)). It used to delete it with its data.

- **Upgrade `prisma` and `@prisma/composer` together.** Composer 0.47.0 and earlier delete without asking. With one from 0.47.0 or earlier and the other from a later release, `prisma deploy`, `prisma dev` and `destroy` stop with `DEPS.CONVERGE_CONTRACT_MISMATCH`, which says which one to upgrade.
- **A workflow or script that removes a database on purpose** now fails with `CLI.CONSENT_REQUIRED`. Run the command it prints once, from a checkout of the version you want live. A script that calls `deploy` from `@prisma/composer/control` passes `answerQuestions` ([Driving deploys from code](#driving-deploys-from-code)). `destroy` works as before.
- **An extension you wrote yourself** that has `providers` must also declare `dataResources`, the resource types that hold data. Each key is the Alchemy resource type, and each value is a `DataResourceDescriptor` from `@prisma/composer/config`, which needs `kind` (your word for it, such as `database`) and `identify` (its address and its ID on the platform). `dataResources: {}` says that none hold data. Don't use it to silence the error when one does, because a deploy then deletes it without asking. Without it, a deploy stops with `DEPS.EXTENSION_INCOMPATIBLE`.

## Upgrading to jobs that follow the clock

`cron` jobs used to count their interval from the moment the scheduler last started. A `'24h'` job ran at whatever time of day that was, and each change of the schedule, Composer upgrade or restart moved it and could skip a day. Jobs now run at fixed times ([When jobs run](building-an-app.md#when-jobs-run)), and a job can take a cron expression with a time zone.

- **Your existing jobs run at different times.** `'24h'` now runs at midnight UTC, `'7d'` on Thursdays at midnight UTC, `'1h'` on the hour, `'5m'` at :00, :05, :10. If a job must run at another time of day, change it, for example to `{ cron: '0 2 * * *', timeZone: 'America/Chicago' }`, or for weekly work `{ cron: '0 9 * * MON', timeZone: 'America/Chicago' }`.
- **The first run after the upgrade can come almost two intervals after the last one.** Say a `'24h'` job last ran on Monday at 00:05 UTC and was due again on Tuesday at 00:05. If you upgrade on Tuesday at 00:04, it runs next on Wednesday at 00:00. Where a missed day matters, deploy the upgrade soon after the job has run, which keeps the gap to about one interval, or run the work once by hand.
- **`defineSchedule` rejects an interval that is not valid**, such as `'24 hours'`. It used to fail only when the deployed scheduler started.
- **During the first deploy with this version a job can run twice**, because the old scheduler does not say which run it is triggering.
- **Handlers get a second argument**, `{ scheduledAt }`. Handlers that take only `deps` need no change.
- **If you call `runScheduler` in a test**, `call` now receives `{ jobId, scheduledAt }` instead of the job id, and `setTimer` is a one-shot timer such as `setTimeout`, with `now` beside it for the clock.
- **If you read `schedule.jobs`**, an entry has either `every`, or `cron` and `timeZone`.

## Upgrading to databases that keep their region

In 0.47.0 and earlier, a deploy with another region than a database's replaced the database with a new, empty one. That could also happen with no region set, when the Project's region was another one. Now the database stays ([Credentials](#credentials)). Upgrade every place you deploy from, CI included: an older version can still replace a database.

There is nothing to change in your app. If an earlier deploy stopped in the middle of such a replacement, the next deploy goes on with the live database and says that it dropped the replacement. Three other messages can appear:

- **A warning that an earlier deploy began to replace a database.** It names two databases. The app uses the newer one, and the older one was not deleted, so it can still hold the app's earlier data. If you need that data, copy it from the older database into the newer one. Don't delete the newer one: the next deploy would create another empty database, and not go back to the older one. The warning appears only once, so note both ids. The older database also stays when the `destroy` operation removes the environment; only deleting the Project deletes it too. The Branch of a preview can't be deleted while it holds a database, so destroying that preview fails at its last step until you delete the older database in the [Prisma Console](https://console.prisma.io).
- **`There are two Prisma databases for '<address>'`.** The deploy stopped, because an interrupted deploy had created a second database. The message says which one the app has used until now, and what to do.
- **`has no deploy state, but already holds 1 resource(s)`, after you destroyed the app or an environment.** The interrupted deploy had created a second database that it never recorded, so the destroy didn't know of it. If that database holds nothing you need, delete it in the [Prisma Console](https://console.prisma.io) and deploy again.

A database that was deleted on Prisma Cloud, by such a deploy or in the Console, is now created again by the next deploy, empty. The deploy warns that the earlier database no longer exists, with the ids of both.

When Prisma Cloud builds and deploys your app after a push and the build succeeds, its output is not kept, so nobody sees these warnings there: look in the Console for a second database of the app, or for one that is new and empty.

## Upgrading to deploys without `.env` files

For services built with `nextjs()` or `node()`, the deploy used to upload the `.env` files in your build output, and the live service could read them. It no longer does ([`.env` files are not uploaded](#env-files-are-not-uploaded)). If your app relied on one, for example a committed `.env.production`, the first deploy with this version succeeds and the live service no longer has those values.

1. Before you upgrade, open the `.env` files your build output holds. Declare each variable the service reads at run time and pass it to the service's input ([Platform variables](building-an-app.md#platform-variables)), then set its value in the variable group the environment receives: `prisma project variable add 'NAME=<value>' --project '<project id>' --group production`, and the same with `--group preview` for your previews. For `DATABASE_URL`, declare the database instead. If you keep reading it from `process.env`, set the URL of the database that environment should use, not your development one. A value that is not secret can go in `env` in `next.config` instead.
2. Upgrade `prisma` together with the Composer packages. With an older `prisma`, `prisma deploy` stops with `CLI.SECOND_PACKAGE_COPY`.
3. Deploy, first to an environment other than production, and check that the app works. If a value is missing, declare the variable, pass it to the service and set it, then deploy again. Setting it alone is not enough: with the same build output, the deploy keeps the running deployment, which does not have the value.
4. If a file you uploaded held secrets, replace those secrets: earlier deployments still contain the file.

## Upgrading to the new `--json` results and run report

This version changes what `prisma deploy`, `prisma deploy list`, `prisma dev`, `prisma dev url`, `prisma dev stop` and `prisma emulator list` print with `--json`, and the `--report` file, so that their names match the other `prisma` commands. A script or action that reads them needs these changes:

- `prisma deploy --json`: the result is `{ app: { name }, environment, nodes, durationMs }`. It no longer has `summary`, and is never `null`. The platform variables with no value, `summary.findings.unset`, are now `DEPLOY.PLATFORM_VARIABLE_UNSET` warnings in the envelope's `diagnostics`, one per variable.
- `prisma deploy` stopped by `Ctrl-C` or SIGTERM ends with `CLI.ABORTED` and `DEPLOY.INTERRUPTED` in its `diagnostics`. It used to print `DEPLOY.INTERRUPTED` as a message event.
- A `--report` file that cannot be written after a successful deploy now ends `prisma deploy` with exit status 4, its full result and `DEPLOY.REPORT_UNWRITABLE` in `diagnostics`. It used to only warn and exit 0. After a failed deploy, the code is beside the deploy's own error in `diagnostics`.
- The `--report` file's `version` is `3`. `app` is `{ name }` and is absent, not `null`, when unknown. `failure` is absent, not `null`, on success, and is in the shape `prisma` prints a diagnostic: `failure.message` is now `failure.summary`, and `failure.reasons` is now `failure.meta.reasons`. See [The run report](#the-run-report).
- `prisma deploy list --json`: the result is `{ nodes }`, not an array. Each node's `platformId` and `url` are replaced by `entities: [{ kind, id, url? }]`, named as `prisma deploy` names them (`project`, `compute-service`, `postgres-database`, `bucket`). A database node's `kind` is `database`, not `postgres`, and the root's is `module`, not `project`. Piped, it writes one line per resource, as `prisma deploy` does, instead of one per node.
- `prisma dev --json` ends, when stopped, with `"ok": true`, an empty result and exit status 130 (143 for SIGTERM). It used to end with the status of the `dev` process it had restarted, which could report `CLI.CHILD_PROCESS_FAILED`.
- `prisma dev url --json`: `state` is now `status`.
- `prisma dev stop --json`: `app` is now `{ name }`.
- `prisma emulator list --json`: an instance's `state` is now `status`. An emulator that is not running has no `url`. `error` is gone: an emulator that runs but could not be listed is a warning in the envelope's `diagnostics`, with its code and the emulator's kind in `meta.emulator`, and has no `instances`.
- A command that is not a stream, such as `prisma deploy list`, now prints one bare envelope with `--json`, not a `result` event that wraps it.
- `@prisma/composer/control`, for a script that calls the operations:
  - `DeploySuccess.summary` is always there; it is no longer `DeploymentSummary | undefined`.
  - `RunReport` is the version 3 shape above, and `RunReportFailure` is gone: `failure` is a `Diagnostic`, a new export in the shape of the CLI engine's diagnostic. Its next actions are `ConvergeNextAction`s.
  - When `deploy()` succeeds but cannot write the `reportPath` it was given, its success carries `DEPLOY.REPORT_UNWRITABLE` as `reportFailure`.
  - A deploy that failed and could not write its run report either returns its own failure with `DEPLOY.REPORT_UNWRITABLE` as `failure.reportFailure` (the new `DeployFailure` type), the same field a success carries it in. `toEnvelope()` leaves it out, so read it from the returned value. It used to print a warning.
  - `devUrl()` still returns `state` and `devStop()` `app` as a string; the CLI prints them as `status` and `app: { name }`.

## Upgrading to variables stored on each service

Composer 0.44.0 and earlier stored the variables it sets in the project: as branch overrides for a preview environment, and as production variables for production. Every service received all of them. Composer 0.45.0 stores each one on the service that reads it.

The first deploy with 0.45.0 gives every service a new deployment that carries its variables. When all of them are live, the deploy deletes the variables the earlier version stored, with the `COMPOSER__OWNS_…` ones beside them. Your own variables are not touched, and every service keeps its URL and goes on answering. If that deploy stops partway, run it again: it finishes without replacing a service twice.

Upgrade `prisma` together with the Composer packages. When a variable has no value, the deploy prints a `prisma project variable add` command, which an older `prisma` does not have.

Four things to know before you upgrade:

- **Don't deploy the environment with an older version afterwards.** The older version stops before it changes any service, with `No provider is registered for resource type 'PrismaCloud.ServiceVariableNames'`. The message goes on to suggest clearing the state row by hand. Don't: the older version would then deploy, and its changes to these variables would have no effect. Upgrade Composer instead.
- **Deploy the upgrade to every environment first, and other changes to the app after it.** The earlier version's variables are still in the project while that first deploy runs. If the same deploy also removes a dependency, the service still receives the old address and key until its next deployment.
- **A service that your app does not deploy may lose a variable.** Every service on the branch used to receive template variables such as `DATABASE_URL` and `API_URL`. Now only the app's own Services do. If another service reads one, set it on the platform yourself.
- **An environment last deployed with a version before 0.35.0** needs one deploy with a version from 0.35.0 to 0.39.0 first. Addresses changed in 0.35.0, and without that step a service can receive another service's old variable until its next deployment.

A deploy no longer stops when the project already has a variable with a template variable's name, whether you set it or Prisma Cloud manages it. The app's services use Composer's value. If an environment relied on your own `DATABASE_URL`, its services move to the database Composer created, which starts empty, so move the data first if you need it.

## Upgrading to input documents in the artifact

Earlier versions wrote each service's input document as an environment
variable, `COMPOSER_<ADDRESS>_INPUT`. This version writes it into the service's
artifact. The first deploy with this version gives every service a new
deployment that reads its input from its artifact, then deletes the
`COMPOSER_<ADDRESS>_INPUT` variables. Nothing else changes, and there is
nothing to do yourself.

Don't put a deployment made before the upgrade back into service afterwards,
for example by promoting it in the Console: its artifact has no input document,
and the variable it read is gone.

## Upgrading from stages to environments

A place the app runs used to be called a stage. It is now an environment, and
production has a name, `production`:

- `prisma deploy --stage <name>` is now `prisma deploy --environment <name>`.
  `--stage` fails with `CLI.COMMAND_MOVED`, naming the new flag.
- `destroy({ target: ... })` is now `destroy({ environment })`. Production is
  `environment: 'production'`.
- The `--report` file's `stage` field is now `environment`, and its `version`
  is `2`.
- The Prisma Cloud extension (`@prisma/composer-prisma-cloud`) must be the
  same Composer version as the Composer that runs the deploy (the `prisma`
  CLI's, or your own `@prisma/composer` in a script). An older extension would
  read every environment as production, so a deploy or destroy with one fails
  with `DEPS.EXTENSION_INCOMPATIBLE` before anything is deployed or destroyed.
  `prisma dev` refuses it the same way, because it would run every local
  environment as one copy.

## Upgrading to addresses that start with the app name

Earlier versions left the app name out of every address below the root (`auth.database` instead of `storefront-auth.auth.database`), and named the deploy engine's resources `auth.database-db`, `auth.database-conn` and so on. The first deploy with this version moves every resource of an existing environment to its new name in place. Databases keep their rows, buckets keep their objects, and generated secrets and service keys keep their values. The platform resources' `logicalId`s change to the full address in the same deploy. Environment variable keys gain the app name (`COMPOSER_STOREFRONT_AUTH_…`), and services get a new deployment that reads the new ones.

Every name Composer gives a platform resource becomes the full address too:
apps, buckets and Composer's database connections and bucket access keys are
named `storefront-auth.auth.database` and so on. Apps and buckets are renamed in
place, and custom domains stay. Each database connection and bucket access key
Composer made is replaced by a new one with new credentials, which your services
receive in the same deploy. The database and the bucket's objects are kept, and
connections, keys and environment variables you made yourself are not touched.
Anything outside the app that copied the old connection string or access key
needs the new one.

Two things to do yourself:

- **`serviceOrigin()` takes the full address.** Change
  `serviceOrigin('api')` to `serviceOrigin('<app>.api')`. An address that names
  no service fails the deploy, naming the address, while it plans. By then the
  Project and the environment's Branch exist and the Branch's topology is the new one, but
  no resource has been created, changed or deleted. An app that uses
  `serviceOrigin()` can't be deployed under a different name with `--name`,
  because its addresses start with the app's own name.
- **Don't deploy an environment with an older version afterwards.** It would
  look for the old names and recreate every resource, losing their data.

`prisma dev` keeps its local services, databases and buckets: on its first run
it rewrites the directory's record to the new addresses. `prisma dev url` takes
the full address. `prisma emulator list` still shows an instance created before
the upgrade with its old address label (`api` instead of `shop.api`), because
the emulators keep the labels they were created with; `prisma dev --fresh`
recreates the instances with full addresses, and deletes their local data.

## Upgrading from an older state store

Older framework versions stored deploy state differently: first in a workspace-level `prisma-composer-state` project, later in a small `prisma-composer-state` database on each environment's Branch. The current version stores state behind the platform's API and never reads either legacy store — there is no automated migration. The cutover is the same for both generations: destroy, upgrade, redeploy.

An app, database or bucket without a `logicalId`, such as one made in the Console or by another deploy tool, does not get in the way: a first deploy into that Project leaves it alone, and prints its name when the deploy goes ahead. The deploy sets a `logicalId` on every row it creates, so any row that has one counts as a deploy's, whoever set it. The one exception is a database named `prisma-composer-state`, which the deploy takes for a legacy state database (below).

Deploying over a live legacy environment is refused up front. The deploy finds no API-hosted state but sees resources that belong to a deploy (an app, database or bucket with a `logicalId`, or a legacy `prisma-composer-state` database) already on the Branch, and stops with an error saying the environment has no deploy state but its Branch already holds resources — instead of blindly recreating every resource and failing halfway. Cut over per app:

1. On the **old** framework version, destroy every environment: each named one, then production. (Equivalent: delete the environment's Branch — or the whole Project, for production — in the Console or via the Management API.)
2. Upgrade the framework packages.
3. Deploy again — each environment starts fresh, hosted behind the platform state API.

Recreated apps get new generated URLs; anything pointing at the old ones
needs updating.

Legacy leftovers are inert and safe to remove whenever convenient — nothing reads them after the upgrade, and each costs only a database quota slot:

- Branch-hosted generation: destroying on the old version already removed the environment's `prisma-composer-state` database. If you skipped that and deleted Branches by hand instead, each Branch took its database with it — but production's, on the default Branch, survives: delete it in the Console.
- Workspace-hosted generation: delete the workspace-level `prisma-composer-state` project from the Console.

## Upgrading to Prisma ORM 8.0.1

8.0.1 is Prisma ORM's first generally available release. Composer 0.45.0 uses 8.0.0-rc.29 and this version uses 8.0.1: go straight from one to the other with the steps below. If your app is on an ORM release older than rc.29, first follow [Upgrading to Prisma ORM 8.0.0-rc.29](#upgrading-to-prisma-orm-800-rc29).

If you finished the upgrade to 0.46.0 in every environment, signing included, only step 2 is left. Then run `prisma contract emit` and commit what it writes. The ORM's code is the same, so nothing needs signing again.

1. Before you upgrade, with Composer 0.45.0 still installed, point every environment's ref at your newest migration and deploy each environment. Run `prisma dev` once too. Every database then has every migration you have committed, those of the packages you use included. Do this first: the new ORM release removes the migrations that some packages carried, so afterwards you can no longer apply them.
2. Upgrade `@prisma/composer` and `@prisma/composer-prisma-cloud` to this version, `@prisma/composer-cli` too if your app lists it, and `prisma` to 8.0.1. Upgrade the `@prisma/orm-*` packages to the 8.0.1 release: most are numbered 8.0.1, and one that is still early access, such as `@prisma/orm-extension-supabase`, is 8.0.1-ea.0. List each at its exact version, with no `^` or `~`, and change them all in `package.json` before you install once: npm stops with `ERESOLVE` when they are installed one at a time, and `prisma deploy` stops with `CLI.SECOND_PACKAGE_COPY` when `prisma` uses another Composer version. If your `package.json` lists `@prisma/cli-engine`, as a Yarn app made by `create-prisma` does, or an override pins it, set it to exactly 0.12.5. With Yarn, if your `package.json` lists `@prisma/management-api-sdk` at an exact version, as an app made by `create-prisma` does (1.119.0), change it to the range your new `prisma` lists, `^1.126.0`. Otherwise Yarn installs `@prisma/orm-toolchain` twice, and every ORM command stops with `CLI.SECOND_PACKAGE_COPY`. Also search your scripts and CI files for commands that name a `prisma` version, such as `npx prisma@8.0.0-rc.46 deploy`, and change it to 8.0.1: they go on using the old version after the upgrade.
3. Follow the ORM's upgrade instructions from 8.0.0-rc.29 to 8.0.1, up to its section "Deploy and sign every database". Start from 8.0.1's [upgrade reference](https://github.com/prisma/orm/blob/v8.0.1/skills/prisma-8/references/upgrade-app.md), or ask your coding agent to, telling it the project upgrades from 8.0.0-rc.29 to 8.0.1. Steps 1 and 2 already did its "Before you upgrade" and "Install". Five things to know:
   - **A PostgreSQL contract must list the capabilities it requires.** Without a list, `prisma contract emit` now stops. You need to do nothing if `prisma.config.ts` has `requiredCapabilities` beside the contract path, as [Building an app](building-an-app.md#postgres--a-prisma-orm-typed-database) shows, or if the schema has a `capabilities` block. Otherwise add this block to the schema, after its `// use prisma-8` line, or `requiredCapabilities: [...postgres17, ...postgresDriver]` to `defineContract` in a TypeScript contract. The error message and the ORM's instructions show `postgres18`. Write `postgres17`, the version Prisma Postgres runs, and only one of the two: both together are an error. The ORM's instructions cover the other cases.

     ```prisma
     capabilities {
       +postgres17
       +postgresDriver
     }
     ```

   - **An app that uses the auth module needs the `format-version-0-refused` step.** The copy of that module's migrations under `migrations/auth/` has no format version, and every command that reads it now stops with `MIGRATION.FORMAT_VERSION_MISSING`. The script in that step adds it and changes no hash.
   - **An app that uses the pgvector, PostGIS or citext package** has more to do. Read [the notes for it](#an-app-that-uses-pgvector-postgis-or-citext) first.
   - **A model declared with `@@base` now has a collection of its own rows only.** This is `db.orm.public.Bug` for a model `Bug`. Without `@@map` on the model, the collection used to read, update and delete every row of the base model's table. With `@@map`, a delete now also removes the row in the base model's table. No error and no type check reports the change, so check each use before you deploy, as the ORM's `variant-model-collection-is-its-base-narrowed` says.
   - **`prisma contract emit` changes the profile hash of nearly every contract,** because the ORM adds three capabilities to its PostgreSQL lists (`db.fullJoin`, `db.rightJoin` and `db.indexNullsOrder`). That needs no migration. If `storageHash` in `contract.json` changed too, plan one migration, as the ORM's "Emit and plan" says, and point each environment's ref at it with `prisma migration ref set <environment> <migration directory>`.
4. Commit what the instructions changed and what emit wrote, including the snapshots under `migrations/snapshots/`. Merge, and let each environment deploy.
5. Sign each database that existed before the upgrade, once. See [Sign each existing database](#sign-each-existing-database).

### Sign each existing database

A database's signature records the profile hash of the contract it was signed with. A deploy writes a new signature only when it applies a migration, so after an upgrade without one an existing database keeps the old profile hash.

**If you skip this,** deploys still succeed and your services keep working. But `prisma db verify` fails with `CONTRACT.SIGNATURE_MISMATCH`, "The database is signed for other capabilities", and a client for which you turned on `verifyContractSignature` through `clientWith` logs a warning with the same code. Both stop once a later deploy applies a migration of your app.

After the upgrade has deployed, run this from the directory of each `prisma.config.ts`, from a checkout of the deployed commit, once per environment and once for the local dev database:

```bash
prisma db sign --no-advance-ref --db <url>
```

It changes only the signatures: your app's, and those of extensions with their own tables, such as the auth module's. Running it on a database that needs no signing does no harm.

- Copy a deployed database's connection string from the Prisma Console. For the local one, use `"$(prisma dev url <database address>)"` while `prisma dev` is running.
- If it refuses with "This database's change policy permits only migrations", add `--force`. That overrides only this refusal: `db sign` still checks that the database matches the contract.
- `db sign` signs the newest contract in your checkout, so the database must be at it. If you planned a migration in step 3, check that this environment's ref names it and that its deploy has run.

A database created after the upgrade needs no signing. Neither does one you change with `prisma db update` instead of migrations, as a `rawPostgres()` or `prismaPostgres()` database can be: run `prisma db update` on it once, which signs your app's contract. A `postgres()` database always has migrations, the local one too, because every deploy and every `prisma dev` migrates it.

### An app that uses pgvector, PostGIS or citext

These packages no longer create their PostgreSQL extension: your contract declares it. The steps are in the ORM's instructions, under `declare-extension-for-pack`. For a Composer app:

- **Before step 2, find out which schema the extension is in.** Run `SELECT extname, extnamespace::regnamespace FROM pg_extension` on each environment's database.
  - **In `public`:** declare it at the top level of the contract, such as `extension vector {}`. This also works on a new environment's database whatever the name of its role. In the older migration you edit, write `this.createExtension({ extension: 'vector', schema: 'public' })`.
  - **In `prisma`, on any environment:** do the same, and add `this.setExtensionSchema({ extension: 'vector', schema: 'public' })` to the end of the migration you plan, then run that `migration.ts` with `node`. The deploy moves the extension, and does nothing on a database that already has it in `public`. Moving an extension needs rights: the role that deploys must be a superuser, or own the extension and every object in it and be allowed to create objects in `public`. Having created the extension is not enough for one such as citext, whose types belong to a superuser. Without the rights the migration stops with `MIGRATION.EXECUTION_FAILED` and a message such as `must be owner of extension vector` or `permission denied for schema public`, and changes nothing. In that case, have a superuser run `ALTER EXTENSION vector SET SCHEMA public` on that database right before you deploy. Do not run `prisma db update` for this: it changes the database outside your migrations. PostgreSQL cannot move PostGIS. It has to be dropped with every column of its types and their data, so save those tables first and follow the ORM's `extension-in-prisma-schema` before you merge: the deploy runs the migration.
  - **In another schema,** such as `extensions`: declare it there, `namespace extensions { extension vector {} }`. In the older migration, write `this.createSchema({ schema: 'extensions' })` and then `this.createExtension({ extension: 'vector', schema: 'extensions' })`. That schema must be on the search path of the connections that use it.
  - **In different schemas in different environments:** declare it as `namespace unbound { extension vector {} }` and write `this.createExtension({ extension: 'vector' })` in the older migration. This accepts any schema on the search path except `prisma`.
- **Point each environment's ref at the migration you plan,** with `prisma migration ref set <environment> <migration directory>`. A deploy migrates a database only as far as its ref. `prisma dev` applies it to the local database on its next run.

## Upgrading to Prisma ORM 8.0.0-rc.29

Composer 0.41.2 to 0.44.0 use Prisma ORM 8.0.0-rc.28. Composer 0.45.0 uses 8.0.0-rc.29. If your app is on an ORM release older than rc.28, first follow [Upgrading to Prisma ORM's new contract hashes](#upgrading-to-prisma-orms-new-contract-hashes) with Composer 0.43.0 and `prisma` 8.0.0-rc.43, which uses it.

1. Check whether any file in your project contains `__unbound__`. A PostgreSQL app usually has it only through an extension whose contract declares a database extension, such as pgvector. If none does, go on to step 2. If one does, rc.29 renames that namespace to `unbound`, which changes the contract hashes, and every database the app already has must be signed once after the upgrade. Before you upgrade, deploy with the versions you are on, so every database has every migration you have committed, and make the upgrade a release of its own, with no new migration of yours in it.
2. Upgrade `@prisma/composer` and `@prisma/composer-prisma-cloud` to 0.45.0, and `@prisma/composer-cli` too if your app lists it. Upgrade every `@prisma/orm-*` package to 8.0.0-rc.29, and `prisma` to the release whose dependencies are `@prisma/orm-toolchain` 8.0.0-rc.29 and `@prisma/composer-cli` 0.45.0 (8.0.0-rc.45); `npm view prisma@<version> dependencies` shows both. List each of them at its exact version, with no `^` or `~`: with a `prisma` that uses another Composer version, `prisma deploy` stops with `CLI.SECOND_PACKAGE_COPY`. Change all of their versions in `package.json` first and then install once: Composer 0.45.0 requires Prisma ORM 8.0.0-rc.29, so npm stops with `ERESOLVE` when the packages are installed one at a time.
3. Follow the ORM's upgrade instructions from 8.0.0-rc.28 to 8.0.0-rc.29, starting from rc.29's [upgrade reference](https://github.com/prisma/orm/blob/v8.0.0-rc.29/skills/prisma-8/references/upgrade-app.md), or ask your coding agent to do so, telling it the project upgrades from 8.0.0-rc.28 to 8.0.0-rc.29. Step 2 already installed rc.29, so the reference's own bump and install steps are already done. Its instructions end with `prisma contract emit`, which rewrites each `contract.d.ts` with rc.29's new types; commit what it changed. Without `__unbound__` (step 1), the snapshots under `migrations/snapshots/` need no change. With it, the instructions' `unbound-namespace-id` script rewrites the hashes in your contracts, snapshots (and their folder names), migrations and refs; commit those changes with what emit wrote.
4. Merge and let it deploy. Without `__unbound__` (step 1), that is all. With it, each existing database's signature still names the old hashes, so each environment's deploy stops at the migration step, and the service already deployed keeps running. Run the instructions' "Deploy and sign every database" step the Composer way: Composer's deploy runs only the migration step, so you sign by hand once the deploy has stopped. Run `prisma db sign --no-advance-ref --db <url>` from the directory of each `prisma.config.ts`, from a checkout of the deployed commit, once per environment that existed before the upgrade and once for the local dev database. Copy each connection string as step 7 of [Upgrading to Prisma ORM's new contract hashes](#upgrading-to-prisma-orms-new-contract-hashes) says, and add `--force` where the database's change policy permits only migrations, as that step explains. Then run each environment's deploy again. A database created after the upgrade needs no signing.

Then follow [Upgrading to Prisma ORM 8.0.1](#upgrading-to-prisma-orm-801).

## Upgrading to hostnames that deploy before their DNS

Composer 0.44.0 and earlier set up a named hostname through the platform's older custom domain routes, which refused it until the hostname's DNS records were published. This version uses the platform's newer custom domain records, which a deploy creates before DNS exists ([A public URL whose hostname is not serving yet](#a-public-url-whose-hostname-is-not-serving-yet)).

The first deploy with this version takes over the record the platform already keeps for each of these hostnames, and deletes nothing, so the hostname keeps serving throughout. There is nothing to do yourself, with one condition: **that first deploy must not also change a public URL's hostname or the service it targets.** A deploy that does fails before changing anything, naming the public URL and the old and new values:

```text
shop.site: this is the first deploy of this public URL since Composer changed how it sets up hostnames, and it also changes its hostname from 'shop.com' to 'www.shop.com'. Making both changes in one deploy would take the serving hostname out of service. Deploy once with the hostname and target it had before, then change them in a later deploy.
```

Deploy once with the hostname and target unchanged, then make the change in a later deploy. `prisma dev` needs nothing: its local state moves on the next run, whatever you changed.

Going back to Composer 0.44.0 or earlier after a deploy with this version fails safely: the older version refuses the hostname's existing record and deletes nothing.

## Upgrading to the `Prisma.*` resources

This section is for an environment last deployed with a Composer version before 0.11.0. The next deploy converts its deploy state and keeps using the databases and services that already exist, so no data is lost. Its connections and bucket access keys get new credentials, as [the section on addresses](#upgrading-to-addresses-that-start-with-the-app-name) describes. An environment that still uses the older SQL state store is not converted: destroy it and deploy it again, as the section above describes.

**A deploy replaces a service's deployment when its code or its environment changed.** Prisma Cloud gives a deployment its variables when the deployment is created, so a changed value takes effect only through a new one. That includes a connection whose password was rotated, and a platform variable that the service's input names and that you changed outside Composer. The new deployment starts before the old one is removed, and your service's URL stays the same.

**Deploy state holds secrets.** To notice a changed value, Composer records each service's variables in the app's deploy state, and Alchemy does not encrypt them there. Prisma Cloud encrypts the stored state, but anything that reads it through the API gets the values in plain text. Treat anyone who can read the deploy state as able to read those values.

**An app written in code never sets, modifies or deletes `DATABASE_URL` or `DATABASE_URL_POOLED`.** A template database keyed `database` is the one case where Composer sets them, on the app's own Services ([Template Services](#template-services)). Prisma Cloud does not write them on a new project. A project whose default database was created through the Management API before December 2026 can still hold both, managed by Prisma Cloud, and every service on production receives them, as on any Prisma Cloud project. Nothing you declare can carry those names (`variable()` and `variable.secret()` reject them), and every database URL your services use comes from the connection they declare.

Earlier framework versions wrote the placeholder `"-"` under both names, in the production and preview classes. Those rows stay on existing projects. Nothing in the framework reads them; delete them in the Console if you like, or replace them with your own value for a tool outside the framework that insists on `DATABASE_URL`.

On the first deploy after upgrading from a version that tracked the two variables in deploy state, the framework **stops tracking** them. The deploy log reports them as `retained`: the entry is dropped from state and no call is made to Prisma Cloud.

**Environments other than production see two one-time effects on their first deploy after the upgrade**, because a branch-attached database can no longer carry an explicit display name at create:

- Each existing database in such an environment is **renamed** to a generated physical name (`<app>-<resource>-db-<branch-id>-<suffix>`). The database itself, its data, and its ID are untouched — only the display name in the Console changes.
- The database's **default connection credentials are rotated** during that same reconcile. The framework's own named connection — the one your services actually use — is NOT rotated and keeps working. Only credentials minted outside the framework from the database's *default* connection (for example, copied out of the Console) stop working and must be re-issued.

**Production databases created by earlier versions attach to the default Branch on their next deploy.** Earlier versions created production's databases with no Branch — they showed as *Unassigned* in the Console, and every redeploy re-enforced that — while production's compute services sat on the default Branch. Every database now attaches to its environment's Branch: production's to the project's default Branch, any other environment's to that environment's Branch, matching the compute services and the Branch-scoped model above. The first production deploy after the upgrade converges each existing database **in place**: it is attached to the default Branch and renamed to the same generated physical-name shape other environments use (an explicit display name cannot be combined with branch attachment). The database, its data, and its ID are untouched — this is an update of the existing database, never a replacement.

That same reconcile can also **rotate the database's default connection credentials**, exactly as the bullet above describes: rotation happens when the deploy state carries no stored connection secrets for the database — always the case for state migrated from the legacy store. The framework's own named connection — the one your services actually use — is NOT rotated and keeps working. Only credentials minted outside the framework from the database's *default* connection (Console-copied URLs, BI tools, backup jobs) stop working and must be re-issued.

Local dev state written with retired resource types is not converted: if `prisma dev` fails at plan time with `No provider is registered for resource type 'PrismaComposer.…'`, run it once with `--fresh` to clear the stale local state.

## Upgrading to a required `targetRef`

`postgres({ name, contract, config })` now needs `targetRef`, and every deploy runs the ORM's migrate to it. Before, a deploy migrated to the contract your commit emitted unless `targetRef` was set, skipped the migrate when it judged the database already there, and refused any ref that declared policies. To upgrade an app:

1. Add `targetRef` to every `postgres({ ... })` resource. For an app that deploys to environments, `targetRef: resolve([environment.name], ([name]) => (name === 'dev' ? '@contract' : name))` migrates each environment to the ref named after it and `prisma dev` to the contract you emit. A Module whose migrations ship in its own package uses `'@contract'`.
2. For each environment you deploy, commit a ref that points at the newest migration: `prisma migration ref set <environment> <newest migration directory>`, for example `prisma migration ref set production 20260711T1921_init`. Run it from the directory of the `prisma.config.ts` that names the migrations, or pass `--config`.
3. Remove any placeholder `db: { connection: … }` from those `prisma.config.ts` files. The deploy passes the ORM the database it provisioned, so the config names none.

A ref that already declares policies now takes effect: if they differ from the database's, the first deploy after the upgrade fails until whoever administers the database applies them ([When a deploy refuses a ref's policies](#when-a-deploy-refuses-a-refs-policies)).

A database whose schema an older framework version synthesized at first deploy, with no migration authored, is at a contract no migration in your graph reaches. Its deploy fails with the ORM's `MIGRATION.SIGNATURE_NOT_IN_GRAPH`, whose why names the database's contract and whose next actions are the ways back onto the graph. Follow them; none of them resets the database.

## Upgrading to Prisma ORM's new contract hashes

Composer 0.41.0 moved to Prisma ORM 8.0.0-rc.26, which computes every contract hash in a new way. Composer 0.41.2 to 0.44.0 use Prisma ORM 8.0.0-rc.28. Prisma ORM 8.0.0-rc.27 fixed how rc.26 signed a database that a deploy creates, and 8.0.0-rc.28 fixes the ORM's upgrade instructions; upgrade from rc.25 to rc.28 in one go with the steps below, using Composer 0.43.0 and `prisma` 8.0.0-rc.43, then follow [Upgrading to Prisma ORM 8.0.0-rc.29](#upgrading-to-prisma-orm-800-rc29). If you already upgraded with Composer 0.41.0 or 0.41.1, follow [Upgrading from Composer 0.41.0](#upgrading-from-composer-0410) or [Upgrading from Composer 0.41.1](#upgrading-from-composer-0411) instead, then [Upgrading to Prisma ORM 8.0.0-rc.29](#upgrading-to-prisma-orm-800-rc29). Your contract, its migrations, their snapshots, your refs and each database's contract signature all move to the new hashes together, once. Until a database is signed with the new hashes, its deploy fails at the migration step with the ORM's `MIGRATION.SIGNATURE_NOT_IN_GRAPH`. Whatever that error advises (the ORM's signing step, `prisma db update`, or writing new migrations), sign the database as step 7 says. Step 7 is Composer's form of the ORM's signing step: you sign by hand after the deploy stops, not in the deploy. Do not run `prisma db update`: it changes the schema outside migrations. The service already deployed keeps running meanwhile.

1. Before you upgrade, deploy with the versions you are on, so every database (each environment, and your `prisma dev` database) has every migration you have committed. A deploy migrates only to the environment's `targetRef`, so first move every environment's ref to your newest migration. The upgrade signs each database at your newest contract, which is safe only for a database that is already there. For a database you keep behind on purpose, follow the ORM's section "A database that is still behind" in place of step 7.
2. Make the upgrade a release of its own, with no new migration of yours in it, and commit your work first, so the changes below can be reviewed. There is no going back once a database has seen the new version: the first deploy or `prisma dev` on it, even one that fails, moves the ORM's own tables from the schema `prisma_contract` to `prisma`. An earlier Composer that deploys to that database afterwards finds no record of its migrations and applies every one of them again, data migrations included. From the first deploy on, every deploy, `prisma dev` and script that changes that database must run the new version.
3. Upgrade `@prisma/composer` and `@prisma/composer-prisma-cloud` to 0.43.0, and `@prisma/composer-cli` too if your app lists it (`prisma` brings its own). Upgrade `@prisma/orm-postgres` to 8.0.0-rc.28, and `prisma` to the release whose dependencies are `@prisma/orm-toolchain` 8.0.0-rc.28 and `@prisma/composer-cli` 0.43.0 (8.0.0-rc.43); `npm view prisma@<version> dependencies` shows both. Add `@prisma/orm-framework`, `@prisma/orm-family-sql`, `@prisma/orm-target-postgres` and `@prisma/orm-toolchain` at 8.0.0-rc.28 to the dependencies of every `package.json` that lists `@prisma/orm-postgres` (in a monorepo, each package with a database, not only the root), and `temporal-polyfill` at `^1.0.8`: the ORM's packages now name each other as peer dependencies, so the app lists each one ([Building an app](building-an-app.md#postgres--a-prisma-orm-typed-database)). This version of Composer also requires `targetRef` on every `postgres({ ... })` resource. If your app does not set it yet, the type check fails with TS2769, "No overload matches this call", on `postgres({ name, contract, config })`, without naming `targetRef`; follow [Upgrading to a required `targetRef`](#upgrading-to-a-required-targetref) as part of this upgrade, after step 5 and before step 6, so that the refs it commits use the new hashes. Change all of their versions in `package.json` first and then install once: Composer 0.43.0 requires Prisma ORM 8.0.0-rc.28, so npm stops with `ERESOLVE` when the packages are installed one at a time.
4. Follow the ORM's upgrade instructions from 8.0.0-rc.25 to 8.0.0-rc.28, with 8.0.0-rc.28 installed. The copy of the instructions installed with rc.25 reads older guides, so start from rc.28's [upgrade reference](https://github.com/prisma/orm/blob/v8.0.0-rc.28/skills/prisma-8/references/upgrade-app.md) and follow it from its first step, or ask your coding agent to do so. Tell it the project upgrades from 8.0.0-rc.25 to 8.0.0-rc.28: step 3 already installed rc.28, so the lockfile no longer shows where you started, and the reference's own bump and install steps are already done. Its first step downloads the newest release's guides and scripts and runs them from there; do not run `prisma skills sync` until the upgrade is done. The rc.25-to-rc.26 instructions' `contract-hash-inputs` script rewrites the hashes in your committed files, including the copy of the auth module's migrations in `migrations/auth/`. It refuses a contract under `migrations/` that still uses the names from before 8.0.0-rc.13 (`table` and `column`) for a generated column value, and prints the command of the rc.13 script that renames them; run that command, then the hash script again. Composer 0.40.0's `orm-demo` example had such a snapshot. Their capabilities step adds `requiredCapabilities` to your contract entry in `prisma.config.ts`; Prisma Postgres runs PostgreSQL 17, so use `[...postgres17, ...postgresDriver]`.
5. Run `prisma contract emit` and commit the result with the script's changes. It also writes your contract's required capabilities into its snapshot under `migrations/snapshots/`, which a deploy to a ref signs a new database with. If it warns with `MIGRATION.CONTRACT_SNAPSHOT_PROFILE_NOT_UPDATED`, it left that snapshot as it was; do what the warning says before you merge. Otherwise each deploy whose `targetRef` names that contract either stops at the migration step or signs a new database so that `prisma db verify` fails; the warning says which.
6. Before you merge, run the queries in the section "Check each database before the deploy" of the ORM's instructions against each database, and wait until every deploy already started has finished. Then merge the upgrade and let it deploy. Merge nothing else until that deploy has run, and never re-run a deploy of an earlier commit. Each environment's deploy stops at the migration step, and the service already deployed keeps running. That step is the first command of the new version to change the database, so it moves the ORM's own tables from the schema `prisma_contract` to `prisma` (step 2) and then stops with `MIGRATION.SIGNATURE_NOT_IN_GRAPH`. From that moment, a deploy of an earlier commit would run the old version against the database and apply every migration again (step 2). That is why you sign only now: signing first would move the tables while a pull request merged before the upgrade could still deploy the old version. Once the upgrade is merged, every later deploy runs the new version.
7. Sign every database the app already has. The database does not change; only its signature moves to the new hashes. Moving the ORM's tables stops without changing anything when one of the checks in the section "Check each database before the deploy" of the ORM's instructions fails, for example when the role that runs the command does not own `prisma_contract` and its tables, or lacks `CREATE` on the database. If the deploy in step 6 stopped for that reason, the tables have not moved, and the signing command moves them, with the same checks. On a Prisma Postgres database Composer created, the connection string from the Console belongs to the role that owns them. Run `prisma db sign --no-advance-ref --db <url>` from the directory of each `prisma.config.ts`, once per environment, and once for the local dev database. It signs your app's space at your newest contract and each extension's space, such as the auth module's, at that extension's newest contract, and prints a line per space such as `app: signed 0d5d438… (was 175be57…)`. A database whose change policy permits only migrations, usually production, refuses with "This database's change policy permits only migrations"; for it, add `--force`, which overrides only that refusal: `db sign` still checks that the database matches each contract, changes no table, and leaves the policies as they were.
   - **Deployed environments.** A deploy never prints a connection string. Copy each database's connection string from the Prisma Console: the app's Project for production, and the Branch named after the environment for any other environment.
   - **An environment the merge did not deploy**, such as an open pull request's preview environment. Its branch still runs the old version, so signing it now would move its tables and its next deploy would apply every migration again. Merge the upgrade into that branch and let it deploy first, as in step 6, then sign from that branch's checkout; or remove the environment.
   - **The local dev database.** It must be running: `prisma db sign --no-advance-ref --db "$(prisma dev url <database address>)"`. Sign before you run `prisma dev` on the new version, because a `prisma dev` that fails stops the app and `prisma dev url` reports only a running database. A `prisma dev --detach` started before the upgrade keeps the database running. If the database is already stopped, start over with `prisma dev --fresh`, which deletes the local data.
8. Run each environment's deploy again, and run `prisma dev` as usual. A database created from now on needs no signing when its ref names the contract step 5 emitted or a later one, because its deploy signs it from that contract's snapshot, or when its `targetRef` is `'@contract'`, because it is signed from the emitted contract. A ref that names an older contract keeps that contract's old capabilities in its snapshot, so a database created for it fails `prisma db verify` with "The database is signed for other capabilities" until the ref moves to the contract step 5 emitted or a later one and that deploy has run.

After the upgrade, `prisma migration status` no longer shows the migrations applied before it as applied, because the database's history keeps their old hashes. It still reports the database as up to date, and `prisma db migrate` does not run them again.

### Upgrading from Composer 0.41.0

Composer 0.41.0 used Prisma ORM 8.0.0-rc.26, whose `prisma contract emit` left your contract's snapshot under `migrations/snapshots/` with the capabilities it had before the upgrade. A database migrates to its `targetRef` on every deploy and every `prisma dev`. When the `targetRef` is a ref name, the ORM signs a database it creates with the capabilities in the snapshot of the contract that ref names. So `prisma db verify` fails against such a database created on 0.41.0, with `CONTRACT.SIGNATURE_MISMATCH`, "The database is signed for other capabilities". Its queries still run, and nothing appears in your service's logs, because Composer's clients do not check the signature unless your app turns the check on through `clientWith`: `prisma db verify` is the only way to find an affected database. A database whose `targetRef` is `'@contract'`, such as a Module's own database or a local dev database under the pattern in [Upgrading to a required `targetRef`](#upgrading-to-a-required-targetref), is signed from the emitted contract and is not affected. Neither are the databases you signed by hand during the upgrade.

1. Upgrade `@prisma/composer` and `@prisma/composer-prisma-cloud` to 0.43.0, and `@prisma/composer-cli` too if your app lists it. Upgrade every `@prisma/orm-*` package to 8.0.0-rc.28, and `prisma` to the release whose dependencies are `@prisma/orm-toolchain` 8.0.0-rc.28 and `@prisma/composer-cli` 0.43.0 (8.0.0-rc.43); `npm view prisma@<version> dependencies` shows both. Change all of their versions in `package.json` first and then install once: Composer 0.43.0 requires Prisma ORM 8.0.0-rc.28, so npm stops with `ERESOLVE` when the packages are installed one at a time.
2. Follow the ORM's upgrade instructions from 8.0.0-rc.26 to 8.0.0-rc.28, starting from rc.28's [upgrade reference](https://github.com/prisma/orm/blob/v8.0.0-rc.28/skills/prisma-8/references/upgrade-app.md) as step 4 above says, or ask your coding agent to do so, telling it the project upgrades from 8.0.0-rc.26 to 8.0.0-rc.28. The guide from rc.27 to rc.28 has no entries; the one from rc.26 to rc.27 does. Besides the snapshot, rc.27 has changes to the ORM's API that may affect your code. The rc.26-to-rc.27 guide's step for the snapshot is to run `prisma contract emit` from the directory of each `prisma.config.ts`, and commit the files it changed under `migrations/snapshots/` if it reports a snapshot it updated. It updates only the snapshot of the contract you emit, which is the one a ref at your newest contract names. If it warns with `MIGRATION.CONTRACT_SNAPSHOT_PROFILE_NOT_UPDATED`, do as step 5 of the main upgrade says: the hash script shipped with Composer 0.41.0 could write new hashes over a snapshot with the names from before rc.13.
3. Merge and let it deploy.
4. From the directory of each `prisma.config.ts`, run `prisma db verify --db <url>` against each database created since you upgraded to 0.41.0 whose `targetRef` is a ref name, such as a new environment's or a preview environment's. Copy each connection string as step 7 above says; a local dev database's is `prisma dev url <database address>`, which reports only a running database. Where it fails with "The database is signed for other capabilities", run `prisma db sign --no-advance-ref --db <url>`, with `--force` where the change policy permits only migrations. `db sign` signs the contract of the checkout you run it from, after checking that the database matches it, so the database must be at that contract:
   - **An environment the step 3 merge deployed, whose ref names your newest contract.** Sign it after that deploy has finished.
   - **An environment the merge did not deploy**, such as an open pull request's preview environment. Its branch may be at another contract than yours. Merge this upgrade into that branch and let it deploy, then sign it from that branch's checkout.
   - **An environment whose ref names an older contract than your newest.** Do not sign it: `db sign` would sign it at your newest contract, which its database is not at. The first deploy after its ref moves to a newer contract applies the migrations and writes the right signature. Until then, a new database created for that ref fails `prisma db verify` the same way. Run `prisma db verify` again after that deploy.
5. Then follow [Upgrading to Prisma ORM 8.0.0-rc.29](#upgrading-to-prisma-orm-800-rc29).

### Upgrading from Composer 0.41.1

Composer 0.41.1 used Prisma ORM 8.0.0-rc.27, and the ORM's guide from rc.27 to rc.28 has no entries. Upgrade the packages as step 1 above says, and run `prisma contract emit` from the directory of each `prisma.config.ts`. If it warns with `MIGRATION.CONTRACT_SNAPSHOT_PROFILE_NOT_UPDATED`, do as step 5 of the main upgrade says: the hash script shipped with Composer 0.41.1 could write new hashes over a snapshot with the names from before rc.13. Then run your checks and deploy as usual. Nothing needs signing. Then follow [Upgrading to Prisma ORM 8.0.0-rc.29](#upgrading-to-prisma-orm-800-rc29).

## Driving deploys from code

`@prisma/composer/control` exports typed `deploy`, `destroy`, `dev`, `devUrl`,
`devStop` and `log` operations that return structured results instead of
printing and exiting. `prisma deploy`, `prisma dev`, `prisma dev url` and
`prisma dev stop` are thin renderers over the `deploy`, `dev`, `devUrl` and
`devStop` operations, so the two surfaces can't drift. `destroy` and `log` have
no command; these operations are how you run them. They read their
credentials from the environment (see [Credentials](#credentials)).

A script imports only `@prisma/composer/control`. The extensions' own
`/control` entries, such as `@prisma/composer/node/control` and
`@prisma/composer-prisma-cloud/control`, are different: only
`prisma.config.ts` imports them (ADR-0017), and the script reaches them
through that file's `deploy` section.

```ts
import { fileURLToPath } from 'node:url';
import { deploy } from '@prisma/composer/control';
import prismaConfig from './prisma.config.ts';

const result = await deploy({
  environment: 'pr-42',
  config: {
    value: prismaConfig.composer,
    file: fileURLToPath(new URL('./prisma.config.ts', import.meta.url)),
  },
});
if (result.ok) {
  // result.value.summary — the deployed topology (app name + each node's
  // address and entities) and the platform variables with no value
  // (`findings`).
} else {
  console.error(result.failure.message); // same fix-naming text the CLI prints
}
```

What to know before embedding it:

- **You pass the config.** Each operation takes a
  required `config: { value, file }` (the `ComposerConfigSource` type): the
  `deploy` section of your `prisma.config.ts` and the path of the file that
  declares it. A relative `file` resolves against `cwd`, not against your
  script, which is why the example builds an absolute one. The operations do
  not look for a config file themselves, but they refuse a config the CLI
  would refuse, before any work starts: a `value` that fails the section's
  checks (passing the whole export instead of its `deploy` property is a
  `CONFIG.FIELD_UNKNOWN` that says so), a `prisma-composer.config.*` beside
  `file` (`CONFIG.FILE_RETIRED`), or a `file` that does not exist
  (`CONFIG.FILE_MISSING`). The deploy imports `file` again while it runs and
  uses its `deploy` property, so `value` must be that export. `log` reads only
  `value`.
- **Inputs mirror the flags, but typed.** A bare `deploy` deploys
  `production`, exactly like the CLI. The entry is the section's `entry`; an `entry` input
  replaces it, resolved against `cwd`, as `--entry` does. `destroy` has no default: its
  `environment` is required, so a script that forgets it fails with
  `DEPLOY.ENVIRONMENT_REQUIRED` instead of tearing down production.
- **Failures are results, not throws.** Every operation resolves to
  `{ ok: true, value }` or `{ ok: false, failure }`. `failure` is a structured
  error with a dotted `code` from a closed registry — for example
  `CONFIG.FIELD_INVALID`, `ASSEMBLE.BUILD_FAILED`, `DEPLOY.ENGINE_FAILED`, or
  `DEPS.EXECUTOR_UNLOADABLE` when the deploy engine cannot be imported — and
  the same fix-naming `message` the CLI prints; branch on `code`. When the
  deploy engine ran and failed (`DEPLOY.ENGINE_FAILED`), the message ends with
  the engine's own errors, whole, with every secret Composer knows redacted. An error that was structured, such as the ORM's, is shown in the layout the CLI prints errors in: its code and summary, its `why`, one `→` line per next action and its docs link, with the structured error it was caused by indented under it. `failure.meta.reasons` holds each of those errors as data, with the same fields, its next actions as `{ kind, label, command?, commands?, url?, reason? }` objects, and its `cause`; the `--report` file carries them as `failure.meta.reasons` too, and `prisma dev`'s `converge-failed` events as `reasons`. A deploy reporting to Prisma Cloud also records the message on the build, which holds at most 5000 characters: when it is longer, the middle of the longest `why` is cut out, so the next actions at the end survive. A `deploy` stopped by its `signal` fails with `DEPLOY.INTERRUPTED`, after it has released the environment's lease. A `destroy` stopped by its `signal` fails the same way. Importing the module executes nothing until you call an operation.
- Composer replaces every secret it knows with `[redacted]` in the deploy engine's output: the value under the name of each platform secret your app declares, in your `config` and `secrets` lists, however short. Other values in those lists, such as the shell's, are printed as they are, apart from values that look like credentials, such as a long value under a name containing `TOKEN` or `KEY`. `deploy` and `destroy` redact each engine event and log line before `onEvent` receives it.
- **`answerQuestions` allows a deletion.** When the deploy would delete a database or bucket, it calls `answerQuestions` with one question for each: its `subject` is the address, and `resources` lists what is there and the `cause`: `removed`, `replaced`, or `left-over` for one that an unfinished deploy left behind, whose `subject` also has its id, as does each of two at one address. Return one answer per question, in order: `{ verb: 'delete', text: question.subject }`, or `undefined` to refuse. Without the callback, or with an answer missing, the deploy fails with `CLI.CONSENT_REQUIRED` before it changes any resource. It is called once per deploy, with an empty list when nothing would be deleted. Answer only for the address you mean to delete:

  ```ts
  answerQuestions: async (questions) =>
    questions.map(({ subject }) =>
      subject === 'shop.catalog' ? { verb: 'delete', text: subject } : undefined,
    ),
  ```

- **`onEvent` reports each step.** Pass `onEvent` to `deploy` to receive a `step-started` and a `step-finished` event per step (`prepare`, `assemble`, one `assemble-service` per service, `connect`, `preflight`, `apply`, one `apply-resource` per resource the engine touches, with its `resourceId` and the engine's `status` word, which is for people to read, `record`), as they happen, and a `message` event for each line the engine logs. A finished step has `outcome`, `durationMs` and the `data` described in [What a deploy prints](#what-a-deploy-prints). Right after `preflight`, a `preflight-findings` event lists the platform variables with no value that no service needs, when there are any. When a step fails, it and the steps around it finish as `failed`; `record` still runs. An `onEvent` that throws does not fail the deploy. A successful result's `durationMs` is the whole deploy's total. `destroy` takes `onEvent` too and reports the same steps without `preflight`, and one `no-local-deploy-state` event as `prepare` starts when the working directory has no `.alchemy` directory.
- **`deploy` and `destroy` run the engine in your process.** `deploy` returns `summary` as a value and reports the engine's progress through `onEvent`; it prints nothing. When a run report was asked for and cannot be written, a deploy that succeeded returns `DEPLOY.REPORT_UNWRITABLE` as its success's `reportFailure`, and a deploy that failed keeps its own failure, with `DEPLOY.REPORT_UNWRITABLE` as its `reportFailure`. While it plans and applies it sets each deploy reporter's variables in `process.env` and changes to `cwd` when your process is elsewhere, then restores both, so a process runs one deploy or destroy at a time (`DEPLOY.CONVERGE_RUNNING`), and from a worker thread `cwd` must be the process's working directory (`DEPLOY.WORKER_THREAD`). Both use the lowering and the converge from the app's own install of `@prisma/composer`, found beside its `prisma.config.ts`, which must speak the same converge contract as the Composer running the operation (`DEPS.CONVERGE_CONTRACT_MISMATCH` otherwise); the package versions may differ. Pass `signal` to interrupt either.
- **`dev` resolves to `{ ok: true, value: session }` or a failure** —
  never an exit code. The session is `{ endpoints, stop(), closed }`, with
  progress (`ready`, `converge-failed`, `config-changed`, `watch-error`, …) delivered through
  `onEvent`. The operation never installs signal handlers; wiring Ctrl-C to
  `session.stop()` is yours.
- **`log` resolves to `{ ok: true, value: { appName, services, lines } }` or
  a failure.** `lines` is an `AsyncIterable` ended by an `AbortSignal` you
  own (stopping early — `break`, `lines.return()` — also ends it cleanly).
  Zero running services is a valid result (empty `services`, finished
  stream), not an error. A consumer that falls behind loses oldest lines
  past a bounded queue and is told via a `lines-dropped` event.

## The full picture

[`docs/design/10-domains/deploy-cli.md`](../design/10-domains/deploy-cli.md)
documents the deploy pipeline end to end — environments and containers, the destroy
contract, the error surface.
