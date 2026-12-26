# Running locally

One command brings your whole app up on your machine — every service, its
databases and buckets, wired together — with **no cloud credentials**.
`prisma dev` runs the same pipeline a deploy runs, but against local
stand-ins for Prisma Cloud, so what you run locally is what you ship. The
logs come from the `log` operation in `@prisma/composer/control`, which you
call from a short script; there is no `prisma` command for them.

| You want to… | Run |
| --- | --- |
| Bring the app up locally | `prisma dev` |
| Hot reload a Next.js service | nothing extra: `prisma dev` runs `next dev` for it (see [Dev servers](#dev-servers)) |
| Start clean (wipe local data first) | `prisma dev --fresh` |
| Run a second, clean copy, for tests | `prisma dev --environment test --fresh` (see [Environments](#each-environment-is-a-separate-local-copy)) |
| Watch the running app's logs | the `log` operation (see [Logs](#logs)) |

`module.ts` is your entry file — the one whose default export is the app's root, built with `appRoot()`, the same file you pass to `prisma deploy`. No `PRISMA_*` variables and no `prisma auth login` are needed; local dev never talks to the platform. It runs as the environment `dev` unless you pass `--environment`, and each environment is a separate local copy of the app.

## Bring it up

Local Postgres runs on `@prisma/dev`. `@prisma/composer-prisma-cloud` declares it as a dependency and resolves it from its own package, so nothing needs adding to your app and your app's own copy, if any, is not used. Nothing about the emulator is needed for cloud deployment or a local app without Postgres resources.

```sh
prisma dev
```

It builds nothing for you (bring your own built output, same as deploy) —
except that a service whose build adapter declares a **dev server**, such as
every Next.js service, runs that dev server instead and needs no build at all
(see [Dev servers](#dev-servers)). It then stands the app up and prints the
**front door** — every service's local URL:

```
dev: ready
storefront: http://localhost:3004
catalog.service: http://localhost:3000
orders.service: http://localhost:3003
```

`dev` prints `ready` only once every service accepts connections on its port, so a request to a printed URL right away connects. After a rebuild, `dev` waits the same way before it prints the URLs again. A service must listen on the port Composer gives it, unless it is declared with `compute({ ..., listens: false })`: such a service, like the cron module's scheduler, is running as soon as its process starts.

If a service exits before it listens, or does not listen within 30 seconds, `dev` fails instead of printing `ready`, and stops the app's other services. The message names the service, its port, and its log file, for example `service "my-app.gateway" exited (code 1) before it accepted connections on its port 3001. Its log: …/svc_….log`. On a first start it is in the message of `prisma dev`'s error that the app could not be converged (`DEV.CONVERGE_FAILED` from the `dev` operation in `@prisma/composer/control`). On a warm start it is the message of the `DEV.SERVICE_START_FAILED` error.

A service that needs longer to start, for example one that runs migrations first, can have more time: set `PRISMA_COMPOSER_SERVICE_READY_TIMEOUT_MS` to the limit in milliseconds (the default is `30000`). A value that is not a positive whole number fails with `DEV.SERVICE_READY_TIMEOUT_INVALID`. The compute emulator reads the variable when it starts, and a running emulator keeps the value it started with; `--fresh` does not restart it. To apply a new value, end the compute emulator's process (its PID is in `compute.json` in the emulators directory, see below), which stops the services of every app that uses it. The next `prisma dev` starts it again with the new value.

`dev` and the `log` operation retry a call to a local emulator only when they cannot connect to it. If that lasts a few seconds, they fail with `DEV.EMULATOR_UNREACHABLE`, which takes the place of `DEV.SERVICE_START_FAILED`, `DEV.ATTACH_FAILED` and `LOG.ATTACH_FAILED` for this case. An error the emulator returns, such as a service that failed to start, is not retried.

From here `dev` keeps running: it watches your built output and, when a
service's build changes, restarts just that service. It prints the output of
the services that run a dev server, and **not** that of the others — with
several services running, streaming them all inline would bury the front door
and the restart notices. Their logs are their own operation (below).

`dev` reads the `deploy` section of `prisma.config.ts` when it starts, and watches the file and every file of yours it imports. When you edit `prisma.config.ts`, including an `app` written in it, `dev` prints that it changed, stops your services and starts again with the new file, as if you had stopped it and run it again; emulators, data and ports are kept, and `--fresh` is not applied again. It restarts the same way when an edit to an imported file changes the section's `extensions`, `state`, `entry`, `config` or `secrets`, or a service's build, such as its `entry` or its dev server, and when what your adapters return or the platform variables your app reads change. When your app is in an `entry`, any edit to a file only `prisma.config.ts` imports, such as a file that exports your `extensions`, restarts `dev` too, since an option inside it cannot be compared. When your app is in `prisma.config.ts`, an edit to a file it imports rebuilds, and a changed extension option in such a file is not picked up until you restart `dev` yourself. Any other edit to an imported file rebuilds like an edit to your app, below. If you edit the app while `dev` is starting, it starts again. If the restarted `dev` cannot start, for example because the file does not load, it says so and tries again when you next save any file of the app. With `--json`, the restarted process's events go to stderr, not stdout. The warning that says `dev` restarts carries `"data": { "restarting": { "eventsOn": "stderr" } }`, and it is the last event on stdout from the session that restarts.

`dev` also watches your app definition files: your entry module, or the `app` in `prisma.config.ts`, and every file of yours it imports, directly or through other files, such as each module's `module.ts`, each `service.ts` and their helpers (files in `node_modules` are not included). When one of them changes, `dev` rebuilds and applies the change: an edit to wiring, an input or a binding takes effect without a restart. An edit that adds or removes a service, a database or another node, or that changes which platform variables your app reads, restarts `dev` by itself, as an edit to `prisma.config.ts` does. An edit that makes your root pass on an input field it did not pass on before fails that rebuild with a message that says to restart `dev`; the running app is left as it was. A file that an edit newly imports is watched from then on. Under Bun, one such import needs a restart: an import of a directory (`./lib`, meaning `lib/index.ts`) that you write before the directory or its `index.ts` exists. `dev` says so when you create the file.

`Ctrl-C` stops your app's service processes and its local Postgres servers,
and exits; so does `dev` ending on SIGTERM or a failure. The data stays, and
so do the ports, so the next `prisma dev` is a warm start — same ports, same
data. `--fresh` is what wipes this app's local instances and data in this
environment before starting.

Being stopped is how `dev` ends normally. With `--json`, it streams one event per line, including an `endpoint` event with each node's address and URL once the app is up, so a script running `prisma dev` in the background can read them. When `Ctrl-C` or SIGTERM stops it, the last line is the result event with `"ok": true`, an empty result (`{}`) and exit status 130 (143 for SIGTERM). After `dev` restarts itself, for example because you added a node, the restarted process's events, its `endpoint` events among them, go to stderr, not stdout: use `prisma dev url <address>` for a node's URL. A restarted `dev` that fails while `Ctrl-C` stops it ends with `"ok": false` and `DEV.STOP_FAILED`, still with 130 or 143; run `prisma dev stop` to stop what is left. `dev` writes no data lines to a piped stdout; `prisma dev url` prints one node's URL.

### Dev servers

A service whose build adapter declares a dev server runs it under `prisma dev`
in place of its built artifact, so your edits are picked up by the framework's
own hot reload instead of a rebuild and a restart:

- **Next.js** (`nextjs({ module, appDir })`): `prisma dev` runs `next dev` in
  `appDir`, using the `next` your app has installed (resolved from `appDir`,
  never one on your `PATH`). No `next build` is needed to run it locally.
- **Node/Bun** (`node({ module, entry })`): none by default — the service runs
  its built `entry`, as before. Write the command on the adapter to get one:

  ```ts
  build: node({
    module: import.meta.url,
    entry: '../dist/server.mjs',
    dev: ['bun', '--watch', 'server.ts'],
  }),
  ```

  It runs in the authoring module's directory with nothing appended, and must
  listen on the port in its `PORT` variable (`HOST` is set too). Remove `dev`
  and the service runs its built `entry` again.
- **A template Service** (`service({ install, build, start })` in `config()`): `prisma dev` runs `build` in the Service folder, as written, when the session starts, and fails with its output if it fails; then `start` is the dev server, run with `sh -c`. `install` is not run, so install dependencies yourself first. The Service must listen on the port in `PORT`, and it reads every Service's URL as `<NAME>_URL` (here `http://localhost:<port>`), as it does when deployed. A `prismaPostgres()` or `bucket()` entry runs on the local Postgres or bucket emulator and its variables point there. The Services start together, as in a deploy, so one that calls another while it starts has to try again until that one answers. A database's `migrate` runs before the dev servers start, and again each time `prisma dev` applies a change to `prisma.config.ts`; under `prisma dev` the environment is `dev`. Every variable declared with `variable()` or `variable.secret()` reaches each Service from the `config` or `secrets` adapters, by default your shell, and `prisma dev` does not start while one has no value. Nothing watches the Service folder: to pick up an edit, stop `prisma dev` and run it again. `start` is also what runs in production, so a separate development command, such as `vite` with hot reload, is not supported yet.

There is no flag: `prisma dev` is the whole command. The output
names each dev server before the app comes up, and its lines are prefixed with
the service's address:

```
shop.web: runs `next dev` in apps/web
dev: ready
shop.web: http://localhost:3001
[shop.web] ▲ Next.js 16.4.0 (Turbopack)
[shop.web] - Local:         http://localhost:3001
[shop.web] ✓ Ready in 319ms
[shop.web]  GET /api/users 200 in 371ms
```

A dev server runs exactly where the artifact would have: on the service's
instance, at its URL, with the environment a deployment gives it. Inside it,
`service.load()` returns the same bindings (a local database is the local
Postgres), `service.input()` the same input document, and `service.port()`
the same port; you never set a `COMPOSER_*` variable yourself. On top of that
it keeps your shell's environment (`NODE_OPTIONS`, proxy settings), which a
deployed artifact does not; Composer's values win over the shell's.

**Secrets come from the adapters in `prisma.config.ts`, not from the dev server's own `.env` loading.** Composer reads each secret before the dev server starts, so a secret that is only in a `.env` that Next.js loads is unset as far as Composer knows: if the service requires it, `prisma dev` stops and names it; if it is optional, the service sees the field as absent. List `dotenv()` in `config` and `secrets`, so Composer reads the `.env` files itself:

```ts
// prisma.config.ts
import { defineConfig, dotenv, environmentVariables } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  deploy: defineConfig({
    entry: './module.ts',
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
    config: [dotenv(), environmentVariables()],
    secrets: [dotenv(), environmentVariables()],
  }),
});
```

`.env.dev` holds values only the environment `dev` reads. Without a `config` or `secrets` list, Composer reads the shell, so `import 'dotenv/config'` at the top of `prisma.config.ts` also works; remove it when you list `dotenv()`. A changed value restarts the dev server on the next `prisma dev`.

What else changes for such a service:

- **It is supervised like any service.** `dev` prints `ready` once the dev
  server accepts connections. If it exits before it listens, or never listens
  on its `PORT`, `dev` fails with `DEV.SERVICE_START_FAILED`, and the message
  adds `A dev server must listen on the port in its PORT variable.` A dev
  server that crashes later is restarted with backoff, as an artifact is.
- **Dev servers start together.** Each waits only until the dev servers it depends on accept connections. A service that runs its built artifact starts before all dev servers when `prisma dev` starts, so it must not wait for one before it listens.
- **Edits to your source are the dev server's business.** `dev` does not
  rebuild for them. A change to an app definition file, such as `module.ts`
  or a `service.ts`, is applied by a rebuild, as above. When a rebuild of another service changes what a dev
  server's environment holds, such as a dependency's URL, the dev server is
  restarted: `` shop.web: its environment changed; `next dev` restarted ``.
- **It has no terminal.** Its output goes through the service's log, so a dev
  server that checks for a terminal drops its colours and keyboard shortcuts,
  and a line reaches your screen a moment after it is written.
- **The standalone build is not run locally.** A bug that only exists in the
  `next build` output, such as a file Next's output trace left out, shows up
  at `prisma deploy`, which still assembles the build.
- **One `next dev` per directory.** Next.js refuses a second dev server for the
  same app, so a `next dev` you start yourself beside `prisma dev` points you at
  the service's URL instead. Use that URL.
- `--detach`, `prisma dev stop` and `prisma dev url` work as for any service.
  `prisma dev url shop.web --json` reports `"runs": "dev-server"` for a service that
  runs one and `"runs": "artifact"` for one that runs its build.

Two errors are specific to dev servers: `DEV.DEV_SERVER_UNAVAILABLE` when the
dev server cannot be found (for Next.js, `next` is not installed in `appDir`),
and `DEV.DEV_SERVER_UNSUPPORTED` when the service's package is too old to run
one — the message names the package to update.

### Run it in the background

`prisma dev --detach` does everything `prisma dev` does up to `ready`, prints
the front door, and exits 0, leaving the app running. It does not watch for
changes, and nothing stops the app until you run `prisma dev stop`:

```sh
prisma dev --detach
curl "$(prisma dev url my-app.gateway)"
prisma dev stop
```

This is the form for agents, scripts and CI, which then have no long-running
process to manage. It combines with `--fresh`, `--name` and `--environment`;
give `prisma dev url` and `prisma dev stop` the same `--environment`. If it fails before
`ready`, it stops the whole app, including one an earlier `--detach` left running, and exits non-zero, as `prisma dev` does. A failed redeploy has already replaced that service's old process, so the previous app cannot be kept. Fix the build and run `prisma dev --detach` again. To
pick up a rebuild, run `prisma dev --detach` again, or run `prisma dev` in the
foreground: it takes over the running app, watches, and `Ctrl-C` stops it.

On a fresh start, each service gets the lowest free port from 3000 up, in dependency order: a service gets its port before the services that call it, and services with no dependency between them go in the order you provisioned them. A warm start keeps the ports services already have.

### Each directory runs its own services, databases and buckets

The services, databases and buckets `dev` runs belong to the directory you
run it in. Two checkouts of the same app, such as two git worktrees, run
separate service processes on separate ports, with separate databases and
separate buckets: a rebuild in one never restarts the other's services, and
a row or an object written in one is not seen by the other. `dev` records
which local instance backs each node in
`.prisma-composer/dev/<environment>/emulator-instances.json`.

A service or a database keeps its port in its directory from one `dev` to the
next, even while it is stopped. If a local instance is gone, for example
because a Composer upgrade discarded an emulator's state, the next `dev`
creates it again, empty, and asks for the port it had; a Prisma ORM
database's (`postgres()`) committed migrations then run again, as on a fresh
start, while a `rawPostgres()` database stays empty. When another directory
has taken that port, the instance gets the lowest free one and `dev` prints
one line, naming a service or a database:

```
[dev] service "my-app.gateway" now uses port 3004: its previous port 3001 is in use
[dev] database "catalog" now uses port 51302: its previous port 51300 is in use
```

A directory keeps the local state of every app you run from it. Running a
different app from the same directory (another entry file, or another
`--name`) stops nothing: both apps run at once, each on its own ports.
`--fresh` wipes only the app you start with it, in its environment.

A stopped service or database keeps its port reserved, and a database its
data, so the instances of a checkout you delete keep theirs. There is no
command to remove them yet.

### Each environment is a separate local copy

`prisma dev` runs as the environment `dev`. `--environment` names another,
and each name is a complete, separate local copy of the app, with its own
services, databases, buckets and ports. Two environments of one app run at
once in one directory, and starting one stops nothing. The common use is a
clean copy for tests that leaves your working data alone:

```sh
prisma dev                                       # dev, with your working data
prisma dev --environment test --fresh --detach   # a clean copy; dev is untouched
prisma dev url my-app.gateway --environment test # test's URL
prisma dev stop --environment test
```

`--fresh` wipes only the environment it runs in. Everything local to one copy
lives in `.prisma-composer/dev/<environment>/`: the record of its instances,
its environment variable values, the key `prisma dev` hashes secret values with, the unpacked artifacts and the bucket objects. Apps that you run from one directory share the record and the environment's name. Each has its own values, key and artifacts in `apps/<app>/`, and its bucket objects in `buckets/<app>/`. An `env.json` directly in the environment's folder is from Composer 0.47.0 or earlier, and is no longer read. The deploy engine keeps
each copy's state in `.alchemy/state/<app>/<environment>`.

Environment names are case-sensitive, but on a case-insensitive filesystem,
such as the default on macOS, `Dev` and `dev` would share one folder. So the
first `prisma dev` in an environment records its exact name in its folder, and
`prisma dev`, `prisma dev url`, `prisma dev stop` and the `log` operation
refuse a name that differs from the recorded one with `DEV.ENVIRONMENT_NAME_MISMATCH`.
Use the recorded name, or one that differs from it by more than case.

**Upgrading from a version with one local copy per directory.** The first
`prisma dev`, `prisma dev url` or `prisma dev stop` after the upgrade moves
the directory's existing local state into the environment `dev`, so your
databases, bucket objects and ports are kept, and an app started with
`--detach` before the upgrade can still be stopped.
Keep `@prisma/composer-prisma-cloud` on the same Composer version as the
`prisma` CLI: an older one would put every environment in one copy, so
`prisma dev` refuses it with `DEPS.EXTENSION_INCOMPATIBLE`.

**Upgrading from 0.47.0 or earlier with several apps in one directory.** These apps shared one file of environment variable values. A dev server could start with the `DATABASE_URL`, bucket variables or Service URLs of another app, if that one was written as `config('shop', { ... })`. `--fresh` on one app also deleted the values of the others. Now each app gets its own values again the next time you run `prisma dev` for it, without `--fresh`. Do that also for an app that you left running with `--detach`.

**Before you upgrade, copy the rows you need that an app wrote to another app's database.** Start the other app, and `prisma dev url <other app>.<database>` prints the URL of its database. The upgrade starts every local database empty, because the local Postgres has a new version: see "Upgrading Composer can start your local databases empty, once" under [What's local vs. what's real](#whats-local-vs-whats-real). If you have already upgraded, start the other app: the first `prisma dev` for it names the folder that holds the old data of its database, rows included. It prints this once. Afterwards the path is under `announcedSetAsideData` in `.prisma-composer/dev/<environment>/emulator-instances.json`. Only the old PostgreSQL can read it: open a copy of the folder with `@electric-sql/pglite` 0.4.3 and the database name `template1`. Objects that an app wrote to another app's bucket are still there after the upgrade, as files in `.prisma-composer/dev/<environment>/buckets/<other app>/`. `--fresh` on the other app deletes all of this.

### Finding a running node, and stopping the app

Ports differ from one directory and environment to the next, so don't
hard-code `localhost:3001`. From another terminal in the same directory, ask
where a node of the running app answers, by its address, which starts with the
app name. It asks about the environment `dev`; pass `--environment` for
another:

```bash
prisma dev url my-app.gateway
```

A service gives `http://localhost:<port>`, a database its connection string
(with its local credentials), and a bucket its S3 endpoint followed by
`/<bucket>`. A node inside a nested module has a longer address, such as
`my-app.catalog.database`. The address names the app, so `dev url` does not
load your entry file.

The URL alone goes to stdout, whether it is a terminal or a pipe, so a script
uses it directly. Check the exit status first, so a failure does not run
`curl` with an empty URL:

```bash
url=$(prisma dev url my-app.gateway) && curl "$url"
```

`prisma dev url`, `prisma dev stop` and `prisma emulator list` first ship in
the `prisma` release after 8.0.0-rc.23, which already writes a command's plain
data to a piped stdout. `--json` gives the full result,
`{ address, kind, url, status }`, or on failure the error with its code. A service also has `runs`.

`dev url` only reports a node that is running, so the URL it prints answers. Otherwise it fails with
a code a script can branch on:

- `DEV.NOT_STARTED_HERE`: `prisma dev` never ran that app in that
  environment in this directory.
- `DEV.ENVIRONMENT_NAME_MISMATCH`: the environment's folder belongs to
  another environment whose name differs only in case, such as `dev` for
  `--environment Dev` on macOS.
- `DEV.ADDRESS_UNKNOWN`: the app has no node at that address; the message
  lists the ones it has.
- `DEV.EMULATOR_UNREACHABLE`: the emulator the node runs on is not running.
- `DEV.NOT_RUNNING`: the node exists but is not running. Usually it is
  stopped: `prisma dev stop` and `prisma dev` ending both stop an app's
  services and database servers. A service
  that keeps crashing is reported this way too, with the path of its log; and
  a node the emulator lost is created again, empty, by the next `prisma dev`.

`prisma dev stop` stops the app's service processes and database servers in one environment, as `Ctrl-C` does. It finds the app as `prisma dev` does, from your entry file or `--name`, and stops the environment `dev` unless you pass `--environment`. If that app never ran in that environment here, it fails with `DEV.NOT_STARTED_HERE`. Use it to stop an app started with `--detach`, or when `prisma dev` was killed without the chance to stop it. Data and ports are kept, so the next `prisma dev` is still a warm start. It lists what it stopped; when nothing of the app was running, it says so and still succeeds. Piped, it writes one line per node it stopped with two tab-separated fields: the node's address and its kind. `--json` gives `{ app: { name }, environment, stopped: [{ address, kind }] }`.

`prisma emulator list` shows every local emulator on the machine, whether it is running, and every instance on it, with the directory, app and address it belongs to. It works from any directory. Piped, it writes one line per instance with seven tab-separated fields: the emulator's kind (`service`, `database` or `bucket`), the instance id, its URL, its status, the address of the node it runs, the absolute path of the directory `prisma dev` ran from and the environment. The last three are empty for an instance Composer did not label, and the environment is also empty for an instance created before each environment had its own copy. An emulator that is running but does not answer, or answers with an error, is shown with that error, and the others are still listed. `--json` gives `{ emulators: [{ kind, running, url, instances }] }`, where each instance is `{ id, kind, url, status, labels }`. An emulator that is not running has no `url` and `instances: []`. One that runs but could not be listed has no `instances`, and is reported as a warning in the envelope's `diagnostics`, with the code `DEV.EMULATOR_UNREACHABLE` or `DEV.EMULATOR_FAILED` and the emulator's kind in `meta.emulator`. `prisma emulator start` and `prisma emulator stop` are planned.

Each command's piped lines are listed in [Piped output](#piped-output).

Prisma 7's `prisma dev ls`, `prisma dev rm` and `prisma dev start` fail with
`CLI.V7_COMMAND`. Its `--port`, `--db-port`, `--shadow-db-port` and `--debug`
on `prisma dev`, and `--debug` on `prisma dev stop`, fail with `CLI.V7_FLAG`.
Both exit with status 2 and say why. `dev ls` points to `prisma emulator list`,
`dev start` to `prisma dev --detach`, and `dev rm` to `prisma dev --fresh`,
which deletes the app's local services, databases and buckets in one
environment, and their data, then starts the app again. The flags point to the
command's help. There is no port to pass: `prisma dev` gives each environment
its own ports and keeps them between runs, and `prisma dev url` prints where a
node answers.
Each error also says how to keep using Prisma 7: install its CLI with
`npm install --save-dev @prisma/prisma7@7` and run the Prisma 7 command with
`prisma7`, with a placeholder for each value it needs, such as
`prisma7 dev rm <name>` or `prisma7 dev --port <port>`.

`--fresh` is also the fix when a framework upgrade leaves stale rows in this
app's local dev state — the symptom is a plan-time error naming an
unregistered resource type (for example
`No provider is registered for resource type 'PrismaComposer.Database'`).
Note `--fresh`
wipes local *data* too — database contents, bucket objects, instance state —
not just the resource bookkeeping; the next start rebuilds empty resources.
Use it when the local data is disposable, which in a dev loop it usually is.

## Piped output

When stdout is a pipe or a file, Composer's commands write data lines to it, one record per line. Everything else, such as progress, tables and warnings, goes to stderr, so `prisma deploy > out.txt` leaves only data lines in `out.txt`. `--json` gives each command's full result instead.

The rules for every line:

- Fields are separated by a tab.
- A backslash, tab, newline or carriage return inside a field is written as `\\`, `\t`, `\n` or `\r`, so each line stays one record.
- An absent value is an empty field. The line still has every field, so `cut -f4` always reads the fourth one.
- Fields are only ever added at the end of a line. Changing, removing or reordering a field is a breaking change.

| Command | One line per | Fields |
| --- | --- | --- |
| `prisma deploy` | deployed entity | node address, entity kind (`compute-service`, `postgres-database` or `bucket`), entity id, URL (empty for an entity without one) |
| `prisma deploy list` | platform resource a node deployed to | node address, resource kind (`project` for the root, `compute-service`, `postgres-database` or `bucket`), resource id, URL (empty for a resource without one) |
| `prisma dev stop` | node it stopped | node address, node kind (`service`, `database` or `bucket`) |
| `prisma dev url` | the node asked for | URL |
| `prisma emulator list` | emulator instance | emulator kind (`service`, `database` or `bucket`), instance id, URL, status, node address, directory, environment |

A command with nothing to report writes no lines and still exits 0: `dev stop` when nothing was running, and `deploy` and `deploy list` for a node that has nothing on the platform (such as a module or S3 credentials). `prisma dev` writes no data lines; its URLs are in its `--json` events and in `prisma dev url`. [Deploying](deploying.md#environments) says how to tell these apart.

The directory in `emulator list` is an absolute path, unlike the paths other `prisma` commands print, which are relative to the working directory. The list covers every app on the machine and runs from any directory, so a relative path would change with the directory you run it from and would not identify an app reliably.

## Logs

The `log` operation tails the merged logs of the already-running app — one
stream, each line tagged with the service it came from. Run a script like this
from the directory you run `prisma dev` in:

```ts
// logs.ts
import { fileURLToPath } from 'node:url';
import { log } from '@prisma/composer/control';
import prismaConfig from './prisma.config.ts';

const stop = new AbortController();
process.on('SIGINT', () => stop.abort());

const result = await log({
  config: {
    value: prismaConfig.deploy, // prismaConfig.composer if your config names the section `composer`
    file: fileURLToPath(new URL('./prisma.config.ts', import.meta.url)),
  },
  tail: 20,
  signal: stop.signal,
});
if (!result.ok) {
  const { message, why, fix } = result.failure;
  for (const text of [message, why, fix]) if (text !== undefined) console.error(text);
  process.exit(1);
}
for await (const { service, line } of result.value.lines) {
  console.log(`[${service}] ${line}`);
}
```

The `log` operation reads no credentials. It follows live, like `tail -f`,
until the signal aborts. It only *reads* the
running app — it never builds, provisions, starts, or stops anything, so you
can start and stop it freely alongside a running `dev`.

- **One service:** pass its full address, `address: 'my-app.cron.runner'`,
  exactly as the front door prints it.
- **How much history:** `tail` sets how many recent lines to show before
  going live (default 0, live only). Each service's log is cleared when it
  starts fresh, so it only ever holds the current run — you're never
  scrolling back through past `dev` sessions.
- **Nothing running yet?** If you haven't started the app with `prisma dev`
  (or stopped it), `log` resolves with an empty `services` list and a stream
  that has already ended.

## What's local vs. what's real

Everything above the cloud boundary is real: your actual service code, real
databases you can migrate and query, real object storage. What's swapped are
the *providers* underneath — local emulators stand in for Prisma Cloud, so no
token, workspace, or network is involved. What follows from that:

- **Secrets come from the `secrets` adapters.** `prisma dev` reads each secret from what the `secrets` adapters in `prisma.config.ts` return, never makes one up, and never reuses a value from an earlier run. List `dotenv()` in `config` and `secrets`, with `environmentVariables()` after it to keep the shell:

  ```ts
  // prisma.config.ts
  import { defineConfig, dotenv, environmentVariables } from '@prisma/composer/config';
  import { nodeBuild } from '@prisma/composer/node/control';
  import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
  import { definePrismaConfig } from 'prisma/config';

  export default definePrismaConfig({
    deploy: defineConfig({
      entry: './module.ts',
      extensions: [prismaCloud(), nodeBuild()],
      state: prismaState(),
      config: [dotenv(), environmentVariables()],
      secrets: [dotenv(), environmentVariables()],
    }),
  });
  ```

  `dotenv()` reads `.env`, `.env.local`, `.env.dev` and `.env.dev.local` beside `prisma.config.ts` for the environment `dev`, a later file winning. `.env.dev` holds values only the environment `dev` reads. With no `secrets` list, `prisma dev` reads the shell it runs in, so `import 'dotenv/config'` as the first line of `prisma.config.ts` also works; remove it when you list `dotenv()`.

  If a secret your service's input schema requires is unset or empty, `prisma dev` stops before it starts anything and names the variable and the service. If the schema marks the secret optional, the service starts and sees that field as absent. Change a value and run `prisma dev` again, without `--fresh`, and the services that read it restart with the new value.

  **`.env` and `.env.local` are read by every environment, including `prisma deploy` to `production`.** The deploy does not copy a secret to the platform, but a plain value in those files becomes the deployed root input. Put local-only values in `.env.dev` or `.env.dev.local`.

  A `.env` that only your framework loads (Next.js, for example) does not count, because Composer reads each secret before the dev server starts (see [Dev servers](#dev-servers)).

  A service that runs its built artifact has no `.env` files at all: they are left out of the artifact, as they are on a deploy.

  `prisma dev` treats as secrets only the values under the names of the graph's platform secrets, and redacts those values in what it prints. The other values in `.env` and the shell are not secrets to it, and print as they are, apart from values that look like credentials, such as a long value under a name containing `TOKEN` or `KEY`.

  Each service that runs its built artifact gets only the platform variables its own input points at. A dev server also gets everything in your shell. In a service that runs its artifact, code that reads `process.env.X` directly, where `X` is bound by another service, gets nothing under `prisma dev`. On Prisma Cloud every service receives every platform variable set for its environment, so do not rely on this isolation there.
- **A plain platform variable comes from the `config` adapters.** For each `variable({ name })` node a service reads, `prisma dev` reads the value under the variable's name from what the `config` adapters return, at start. Set it in `.env.dev` or the shell, as you would a root input field. An unset or empty value is left out of the service's input, and the schema decides, as for a secret. A value that is not text, such as a number an adapter returns, stops `prisma dev` before any service starts, naming the variable, the node and the services that read it. A value that holds one of your secrets' values is refused too, because `prisma dev` gives plain values to your services as plain configuration. A variable declared with a `schema` is then decoded and validated, with the same code as at boot: a text that does not decode or fit stops `prisma dev` before any service starts, with the boot error followed by `prisma dev cannot start, because service "shop.mailer" reads it.` ([Building an app § A typed platform variable](building-an-app.md#a-typed-platform-variable)).
- **Changing a value an adapter returns restarts `prisma dev`.** At the next rebuild, `prisma dev` says `The values the config or secrets adapters return changed since dev started. Restarting dev.` and restarts itself with the new values.
- **Changing which platform variables the app reads restarts `prisma dev`.** `prisma dev` works out each platform variable's value when it starts. If a rebuild's graph adds a read, removes one, moves one to another field, or changes a node (such as renaming its variable or making it a secret), `prisma dev` does not apply it in the running session. It says `The platform variables the app reads changed since dev started: reads of "shop.smtpPort" were added. Restarting dev.` and restarts itself, which works the values out again. The check runs against your app as it is on disk, so it sees an edit to `module.ts` and to the modules it imports.
- **The emulators outlive a session.** They're shared, machine-wide daemons,
  so your data survives `Ctrl-C` and even a reboot until you `--fresh`. That's
  what makes restarts warm. The one exception is a Composer upgrade that brings a newer PostgreSQL (see below).
- **`PRISMA_COMPOSER_EMULATORS_DIR` gives a checkout or a CI job its own emulators.** By default every `dev` on the machine shares one set of emulator daemons, registered under `~/.prisma-composer/emulators`; each directory still gets its own services, databases and buckets on them. Set the variable to an absolute directory and `dev` starts and finds its compute, Postgres and buckets daemons, their registry and their state there instead. Each picks free ports, so several can run side by side. A relative path is refused with `DEV.EMULATORS_DIR_INVALID`; `~` is not expanded. If a Composer that uses `@prisma/dev` 0.27.1 or later and an older one use different directories on one machine, a database can fail to start with `belongs to another Prisma Dev server`: `prisma dev --fresh` recovers, and deletes the app's local data. `emulatorRegistryRoot()` from `@prisma/composer-prisma-cloud/local-target` returns the directory in effect. A local database's data is kept by `@prisma/dev` in its own data directory (`~/Library/Application Support/prisma-dev-nodejs/` on macOS, `$XDG_DATA_HOME/prisma-dev-nodejs/` on Linux), under a name unique to the database, whatever the variable says.
- **Simultaneous requests work, but only one transaction is open at a time.** Each connection to a local database has its own prepared statements, settings and transactions, as on Prisma Postgres. Queries and transactions take turns, though: the next one starts when the current one has ended. Session advisory locks (`pg_advisory_lock`) are shared by all connections, so locally they keep no one out. Two things follow:
  - A query can fail with `55P03`, although a deployed database would run it. It was waiting while another connection left a transaction or a query open and unused for 4 seconds. Look at what that connection was doing:
    - **Code inside its transaction runs a query on another connection.** The transaction then waits for that query, and any query that waits, this one or another request's, can get the error. Run it on the transaction's own connection, unless it is meant to survive a rollback; then run it after the transaction ends. On a deployed database it runs without an error, but outside the transaction: it doesn't see the transaction's changes, and a rollback doesn't undo it.
    - **Its transaction is only slow,** for example because it calls a slow service. The code is correct: the transaction itself still commits, a deployed database runs both at once, and nothing has to change. A local test can use a faster stand-in for the slow service.
    - **Its transaction was never committed or rolled back,** for example after an error. This is a bug when deployed too, because the transaction keeps its locks and its connection: every path, errors included, must commit or roll back. A database tool can also have left one open; end it there.
    - **It reads a cursor or a stream with pauses,** for example because it handles each row before it reads the next. Read all its rows first, or run the other query after it ends.
  - A test that passes locally doesn't show that your code is free of race conditions, because two transactions never overlap. Test that in a deployed environment: `prisma deploy --environment race-test`. If your `targetRef` follows the environment's name, [commit a ref for it first](deploying.md#ci), and [remove the environment](deploying.md#removing-an-app-or-an-environment) when you are done.

  The [README of `@prisma/dev`](https://www.npmjs.com/package/@prisma/dev) lists every difference from a hosted database, under "Connections and transactions".
- **The local Postgres is PostgreSQL 19, and Prisma Postgres runs PostgreSQL 17.** SQL that is new in PostgreSQL 18 or 19, such as `uuidv7()`, works locally only. In a migration it stops the deploy, and in a query it fails when the deployed app runs it.
- **Upgrading Composer can start your local databases empty, once.** This happens when the new version brings a newer PostgreSQL, which can't read the data of the old one. It does so when you move from a Composer whose local Postgres is version 17 to one with version 19. The next `prisma dev` then creates the tables of your `postgres()` databases again from their migrations, keeps the old data, and says where. A `rawPostgres()` database stays empty until your app creates its tables. Deployed databases are not affected.

  ```
  [dev] the local database "shop.catalog" starts empty: the local Postgres has a new version, which can't read data from PostgreSQL 17. Add your local data again if you need it. The old data is in /home/me/.local/share/prisma-dev-nodejs/pcdev-db_02c4…/.pglite.pg17.bak
  ```

  Seed or enter your local data again. The folder is only there in case you need something from it, and only a PostgreSQL of the old version can read it. `prisma dev --fresh` deletes it together with the database. Objects in buckets stay.

  An older Composer can't open the new database. If you switch to a branch that has one, `prisma dev` fails with `PGlite failed to initialize properly`. The data that branch had before is in the folder that was moved aside. To keep the new database, give the older branch one of its own, which starts empty, in one of two ways:

  - Check the older branch out in a directory of its own, for example with `git worktree`. It has [its own databases](#each-directory-runs-its-own-services-databases-and-buckets).
  - Or run it as another environment, `prisma dev --environment old-branch`. If your `targetRef` follows the environment's name, first create the ref with `prisma migration ref set old-branch <newest migration directory>`; you don't have to commit it.

  If you need neither, `prisma dev --fresh` on the older branch starts again with an empty copy, and deletes both the new database and the old data.

Windows isn't supported yet.

## Where to go next

- [Deploying and operating](deploying.md) — the same app, on Prisma Cloud.
- [Local dev, in depth](../design/10-domains/local-dev.md) — how the pipeline
  and the emulators actually work.
