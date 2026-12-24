# The deploy commands (`prisma deploy`, `prisma dev`)

Prisma Composer's deploy entrypoint: what the `prisma deploy` and `prisma dev`
commands do, the contracts they introduce, and what stays out of its scope.
The decisions it
rests on are recorded in
[ADR-0003](../90-decisions/ADR-0003-deploy-derives-everything-from-the-root-node.md)
(the application derived from the root node),
[ADR-0004](../90-decisions/ADR-0004-paths-resolve-relative-to-the-authoring-file.md)
(every path is relative to the file that writes it),
[ADR-0005](../90-decisions/ADR-0005-users-build-the-framework-assembles.md)
(users build, the framework assembles),
[ADR-0006](../90-decisions/ADR-0006-every-node-is-named.md) (node names; the
root's name names the application),
[ADR-0007](../90-decisions/ADR-0007-deploy-drives-alchemy-through-a-generated-stack-file.md)
(the generated stack file, now superseded), and
[ADR-0008](../90-decisions/ADR-0008-wrapper-inlines-everything-except-runtime-builtins.md)
(wrapper inlining), and
[ADR-0017](../90-decisions/ADR-0017-control-plane-loads-through-the-app-config.md)
(control plane loads through the app's config, the `deploy` section of
`prisma.config.ts` per
[ADR-0049](../90-decisions/ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md)),
and
[ADR-0050](../90-decisions/ADR-0050-composer-runs-as-prisma-deploy-and-prisma-dev.md)
(the command surface: two commands in the `prisma` CLI, no Composer binary).

## Scope

Two commands, mounted by the `prisma` CLI from `@prisma/composer-cli`'s
command family, plus one operation with no command. The family also carries
`prisma deploy list`, below, and `dev url`, `dev stop` and `emulator list`,
which act on the local app and the local emulators; the
[local dev guide](../../guides/running-locally.md) covers those three
([ADR-0053](../90-decisions/ADR-0053-dev-url-dev-stop-and-emulator-list.md)).

- **`prisma deploy`** — deploy the application whose root node is the default
  export of the entry module, to an environment (default: `production`). The entry is
  `entry` in the `deploy` section of `prisma.config.ts`, resolved against
  that file's directory; `--entry <path>` overrides it, resolved against the
  working directory. The section can instead hold the root itself as `app`,
  read from a native import of `prisma.config.ts`; `app` and `entry` are
  exclusive and `--entry` overrides either. With none of them, the command
  fails with `CONFIG.ENTRY_MISSING`.
  The entry is an input to the tool, not an application fact ([ADR-0003](../90-decisions/ADR-0003-deploy-derives-everything-from-the-root-node.md)).
- **`prisma deploy list`** — list every node the app has deployed in an
  environment (default: `production`), one row per node of the application topology the
  last deploy wrote, in topology order. Each row has the node's address, its
  kind (`module`, `service`, `database`, `bucket`, or another resource's
  type) and the platform resources it deployed to, in the shape `deploy`
  reports entities: the root's is the Project (`project`), and every other
  node's is the Branch's service, database or bucket row with the node's
  `logicalId` (`compute-service`, with its URL, `postgres-database` or
  `bucket`). A node with no row has no entities. These are what is on the
  platform now, so they can differ from what the last deploy reported. It
  finds the environment with the find-only lookup `destroy` uses and creates
  nothing. It reads the topology, not the deploy state, so it never contends
  for the deploy lease. Flags: `--environment`, `--name` and `--entry`, as on
  `deploy`. An invalid environment name fails with
  `DEPLOY.ENVIRONMENT_INVALID`; no
  Project, no Branch or no topology fails with `DEPLOY.TARGET_NOT_FOUND`.
  `@prisma/composer-cli` adds it to the family, because it reads Prisma Cloud
  ([ADR-0053](../90-decisions/ADR-0053-dev-url-dev-stop-and-emulator-list.md)).
- **`destroy`**, an operation on `@prisma/composer/control` with no command —
  tear an environment down (same derivation, Alchemy destroy); the
  environment is always named explicitly (see § Environments and containers). Users call it from a script.
  It runs the config adapters, because Load checks the root's input; it reads no secrets.
- **`prisma dev`** — bring up the application whose root node
  is the entry module's default export (found as for deploy), entirely on this machine, credential-free —
  local counterparts of every provisioned resource, real service processes,
  no platform account. See [local-dev.md](local-dev.md) (ADR-0041) for the
  design; flags: `--entry` and `--name` (same override semantics as deploy),
  `--environment` (the environment to run, default `dev`; each environment is
  a separate local copy) and `--fresh` (before starting, delete the app's
  local services, databases and buckets in that environment, and their data;
  other environments and other apps keep theirs).

`deploy` flags: `--entry <path>` (override the config's entry for one run), `--name` (override the root's name — per-run ephemeral
deploys in shared workspaces), `--environment <name>` (the environment to
deploy, default `production`), `--report <path>` (write the deploy's
outcome as JSON to that file, including its `environment`), `--build-id <id>` (join a deploy record that CI
already created), `--delete <address>` (allow this deploy to delete the database or bucket at that address, repeatable; `<address>:<id>` for one that an unfinished deploy left behind, and for each of two at one address). The `destroy` operation takes the same
`name` and a required `environment`, with no default. `--stage`, the flag's
old name, is retired on `deploy`: it fails with `CLI.COMMAND_MOVED`, naming
`--environment <name>`. `deploy list` has no such redirect, and there
`--stage` is an unknown flag (`CLI.INVALID_ARGUMENTS`). The engine refuses
to start when a redirect names a command the host has not mounted. This
repository's examples and CI run the released `prisma` CLI with the workspace
Composer, and that release does not mount `deploy list`. The redirect can be
added once this repository's `prisma` devDependency is a release that mounts
`deploy list`.
A build command
and topology emission are out of scope (see § Out of scope).

**Runtime.** The command family is runtime-agnostic — no bun-only APIs
anywhere in the CLI or assembly code — so it runs under both bun and node (Node.js 22.18 or newer on the 22 line, 24.11 or newer on the 24 line, or 26 or newer; type stripping imports the user's `.ts` entry natively from 22.18). Under node, the CLI
also registers a synchronous resolve hook (`node:module` `registerHooks`) so
that relative imports inside the entry graph may use `./x.js` or extensionless
`./x` specifiers for `.ts` source files without requiring
`allowImportingTsExtensions`; `.mjs` and `.cjs` specifiers map to `.mts` and
`.cts` respectively. Bun resolves these natively and the hook is a no-op there. One inherent caveat: an app whose service module imports
bun APIs can only deploy under bun, since loading the graph imports that module
— the app's choice, not a CLI limit.

**Where Alchemy runs.** `prisma deploy` runs Alchemy in the `prisma` process, through Alchemy's programmatic API (`alchemy/Alchemist`) ([ADR-0066](../90-decisions/ADR-0066-deploy-runs-alchemy-in-process.md)). It loads core's `lower()` and the converge from `@prisma/composer/internal/converge`, resolved from the directory of the app's `prisma.config.ts`, so they use the app's own install of `alchemy` and `effect`, the same one its extensions and providers come from. The `prisma` host's Composer calls that install, so the two must speak the same converge contract, a number the install exports from `@prisma/composer/internal/converge-contract`; their package versions may differ. A different contract fails with `DEPS.CONVERGE_CONTRACT_MISMATCH`, naming both contracts and both versions and saying which side to upgrade. An app whose `@prisma/composer` cannot be resolved, or predates that entry, fails with `DEPS.CONVERGE_UNRESOLVABLE`. Both fail before anything is created. Alchemy and `effect` load only behind the deploy operation's lazy executor import, so `prisma --version` never loads them. The `destroy` operation runs Alchemy the same way, in the process that calls it, and `prisma dev` runs each converge in a worker thread of its own process ([ADR-0067](../90-decisions/ADR-0067-prisma-dev-converges-in-a-worker-thread.md)). No command starts the Alchemy CLI, so Alchemy runs under whatever runtime the calling process runs under. The invocation table in [docs/guides/deploying.md](../../guides/deploying.md) is the user-facing result.

## The pipeline

`prisma deploy` is one pass from a module path to a driven Alchemy stack:

1. **Load the config.** The `deploy` section of `prisma.config.ts` — loaded
   by the Prisma CLI engine (ADR-0049), never imported by app code — supplies
   the extension registries and the deploy's one state store (ADR-0017).
   Extension factories validate their own environment during config
   evaluation, erroring with the exact variable name — before any slow work.
2. **Import the entry module, or the config that holds the app.** Its default export must be the app's root: an app root built with `appRoot()`, or a module built with `module()`. The graph reachable from it is what deploys. A service is not independently deployable: the CLI refuses it with `COMPOSE.ROOT_NOT_MODULE`, naming the fix (wrap it: `appRoot('name', ({ provision }) => { provision(...); })`). Anything else is `COMPOSE.ENTRY_EXPORT_INVALID`. Every command that loads the entry, including the ones that only read the app's name from it, runs this check. When the section holds the root as `app` and no `--entry` is given, the command imports `prisma.config.ts` natively instead and takes `deploy.app` from that import (or `composer.app`, under the section's former name): a failed import is `COMPOSE.CONFIG_UNLOADABLE`, an import with no `deploy` section or whose `app` is not an app root is `COMPOSE.CONFIG_EXPORT_INVALID`, and a root whose name differs from the `app` in the section the command was handed is `CONFIG.APP_MISMATCH` ([ADR-0049](../90-decisions/ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md)).
3. **Resolve the name.** The root node's name (every node is named — ADR-0006),
   unless `--name` overrides it — CI's per-run ephemeral deploys use this so a
   name never collides with a standing demo. The resolved name is the root's
   address, so every node's address starts with it (`shop.catalog`), on the
   graph the CLI reports and the graph it lowers alike
   ([ADR-0057](../90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)).
   The name must start with a letter or digit and contain only letters,
   digits, `-` and `_`; Load refuses any other. An app that uses
   `serviceOrigin()` can't be deployed under `--name`: the addresses in its
   code start with its own name, which then names no node.
4. **Read the app secrets and the app configuration.** For `deploy` the CLI first calls the `secrets` adapters, then for every command the `config` adapters, in list order, each awaited, and merges what each list returns by top-level key, a later adapter winning. Both lists default to `[environmentVariables()]`. The app configuration is Load's input: it fills the root's input, and Load reads nothing else from it. The app secrets are held in memory. A deploy does not write a value from them to the platform. Once Load has run, the values under the secrets keys of the graph's secret sources, in either list, become the known secrets the CLI redacts, and nothing else in the app secrets is read. An adapter that throws or returns something other than an object fails with `CONFIG.ADAPTER_FAILED` or `CONFIG.ADAPTER_INVALID`. No other process runs an adapter.
5. **Load.** Core's `Load` walks the graph. The root's schema checks the app configuration as the root's input before anything is created. A service with an unwired dependency slot (one an enclosing Module normally wires to a provisioned producer) fails here, with an error naming the input and pointing at the composing Module.
6. **Check the graph, then validate coverage.** Every extension's optional `checkGraph(graph)` runs first, in `deploy`, `destroy` and `prisma dev` (at start and at every rebuild); a check refuses a graph by throwing core's `GraphCheckError`, which fails the command with `COMPOSE.GRAPH_INVALID` and its message; any other throw is a bug. The Prisma Cloud extension refuses two platform variable nodes with one name, a plain platform variable node and a root input field with one name, and a node bound as a service's whole input ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)). Then every node's and build descriptor's `(extension, type)` must have a registry entry in the config; a gap errors naming the extension to add to the config. On `deploy`, an extension that has `providers` and no `dataResources` is refused here too (`DEPS.EXTENSION_INCOMPATIBLE`).
7. **Assemble each service.** Look up the service's build descriptor in the
   registries — `extensions[build.extension].nodes[build.type].assemble` — and
   run it. The assembler resolves its `entry` (and any other path field)
   relative to `dirname(build.module)` — the authoring module the descriptor
   carries (ADR-0004) — no directory discovery of any kind. Assembly validates
   the user's built output exists (missing → "run your build" error; staleness
   is not detected) and produces a normalized bundle `{ dir, entry }`.
8. **Validate the environment name, then resolve each extension's containers.**
   The environment name, including a default such as `production`, must pass
   `git check-ref-format` (`DEPLOY.ENVIRONMENT_INVALID`). A name made only of
   letters, digits, `-` and `_`, starting with a letter or digit, is a valid
   ref by construction and is accepted without running `git`. An invalid name fails outright,
   never silently normalized — the framework's own contract, platform-free
   and checked once, before any extension runs. Containers are resolved after
   assembly succeeds and before the stack is generated, so a deploy that
   cannot assemble never creates anything on any platform: for every
   extension in the config that declares a `container` descriptor
   ([ADR-0038](../90-decisions/ADR-0038-containers-are-an-extension-descriptor.md)),
   the CLI calls `ensure({ appName, environment })` (`deploy`, creates if
   absent) or `locate({ appName, environment })` (`destroy`, finds only). `destroy` against a
   `locate` that finds nothing fails with "nothing deployed for
   `<app>`/`<environment>`" rather than creating one. What resolving a container
   means is entirely the extension's own business — the CLI holds the result
   as an opaque value. See § Environments and containers. The one thing the
   CLI checks is that each container, rebuilt from its serialized form, names the environment it asked for. The CLI passes the
   container's `serialize()` output to the same extension's `deserialize` and
   compares the result's `input.environment` with the name. An extension older
   than the running Composer keeps the input it is given, but resolves from a
   key without `environment`, and its `deserialize` rebuilds only the fields
   it knows. So it could read every name as production, and its rebuilt
   container has no environment. A mismatch, or a `deserialize` that throws,
   fails with `DEPS.EXTENSION_INCOMPATIBLE`, naming the extension and telling
   the user to install the same Composer version of it as the Composer that
   runs the deploy. The check runs on `deploy` and `destroy`, after each
   `ensure` or `locate` and before preflight, Alchemy, teardown or removal,
   and on `dev`, after the local container is resolved and before any
   emulator instance is touched.
   On `deploy`, an older extension's `ensure` may already have created the
   app's Project by then; the check stops everything after that.
9. **Preflight (`deploy` only).** Each extension's `preflight` checks its platform prerequisites before Alchemy runs. The Prisma Cloud preflight asks Prisma Cloud which variables the environment's branch receives (for `production`, the project's default branch), checks that every platform variable a service needs is among them, and sets none. If Prisma Cloud does not answer with the whole list, the deploy fails, naming the call and the branch. A variable a service requires that has no value fails the deploy with `DEPLOY.PREFLIGHT_FAILED`, naming the services that read it and the `prisma project variable add` command that sets it in the variable group the branch receives. The CLI lists the other variables with no value after the step, under `Platform variables with no value:`, and again at the end of the deploy report. The platform reports a service that exits at boot as running and promotes it, so this step is the only check Composer makes for a missing value ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).
10. **Lower and apply.** `deploy` calls core's `lower()` with the pipeline's results as values: the name, the environment, what Load read from the app configuration (`appConfigurationRead`), the graph's node addresses, the assembled bundles, every resolved container, every extension's preflight payload, the platform variables with no value that preflight found (`findings`), and the report hook. It passes the stack value `lower()` returns to `Alchemist.plan` and then `Alchemist.apply`, in the `prisma` process, with Alchemy's stage set as § CLI behavior notes describes ([ADR-0066](../90-decisions/ADR-0066-deploy-runs-alchemy-in-process.md)). No stack file is written and no child is started.
   - **Data.** Between plan and apply, the converge works out which resources that hold data the apply would delete ([ADR-0077](../90-decisions/ADR-0077-a-deploy-deletes-data-only-when-a-person-names-it.md)). It takes the types from every extension's `dataResources`, looks at each generation Alchemy would delete, and asks the platform through the resource's own provider whether it still exists. The operation turns what is left into one question per name, hands them to `answerQuestions`, and fails with `CLI.CONSENT_REQUIRED` when one is not answered. The command answers from `--delete` and the terminal, through the engine's statement prompt. A resource that the app goes on using is refused before anyone is asked (`DEPLOY.LIVE_DATA_AT_RISK`). After a question, the converge reads the state once more before the apply, so a lease that ran out meanwhile stops the deploy. `destroy` and `prisma dev` pass `dataLoss: 'permitted'`, which skips all of this.
   - **Progress.** Alchemy's typed events become step events under the `deploy.apply` step: one step per resource, labelled with Alchemy's status word (`creating shop.api`, then `created shop.api`), and Alchemy's log lines become messages, with every known secret and credential-looking value removed (ADR-0062). Human and JSON output keep one format. Alchemy's console output is replaced, its terminal text becomes redacted message events, and the `prisma deploy` command sends every `console` method to stderr, redacted, while the operation runs. A provider that writes to `process.stdout` directly is out of reach.
   - **Result.** The report hook runs inside the apply, in the same process, so the deployment summary comes back as a value.
   - **Failure.** A failed plan or apply is `DEPLOY.ENGINE_FAILED`. Its message carries the errors Alchemy failed with, with Composer's advice in place of the Alchemy CLI's (`--adopt`) and every known secret and credential-looking value removed. The deployment summary is redacted the same way.
   - **Ctrl-C.** The engine's abort signal interrupts the plan or apply. The plan's scope closes, which releases the environment's state lease (ADR-0045), and the deploy fails with `DEPLOY.INTERRUPTED`. The CLI reports that code as a message (a frame in JSON) and exits 130 through the engine's own abort (`CLI.ABORTED`).
   - **Process state.** For the length of the plan and apply, `deploy` sets each reporter's variables in `process.env`, and changes to the deploy's working directory when the process is elsewhere, because Alchemy reads `.env` and keeps `.alchemy` there. It restores both on every exit path. One process runs one converge at a time, across every install it loads (`DEPLOY.CONVERGE_RUNNING`), and a worker thread cannot change directory (`DEPLOY.WORKER_THREAD`).
   - **Credentials.** The command passes the engine's `ctx.api` and the active credential's workspace as the operation's `credentials`, and `lower()` receives them as `LowerOptions.credentials`. Every Management API request the deploy makes goes through that client, which sets the bearer token and refreshes it: Composer's own resources call it, and Alchemy's Prisma providers and state store reach it through an Effect `HttpClient` that forwards Management API requests to it without their own `Authorization` header and sends other hosts (presigned upload URLs) to node's transport. The client's host comes from `PRISMA_MANAGEMENT_API_URL`; a `PRISMA_API_URL` that names another host fails the deploy with `DEPLOY.MANAGEMENT_API_URL_CONFLICT` before anything is created. No token reaches Composer's code and none is written into `process.env`, so a `prisma login` session deploys like `PRISMA_SERVICE_TOKEN` ([ADR-0066](../90-decisions/ADR-0066-deploy-runs-alchemy-in-process.md)). A caller of the operation that passes no credentials gets a client built from `PRISMA_SERVICE_TOKEN`.

   `destroy` takes the same path with `operation: 'destroy'` ([ADR-0068](../90-decisions/ADR-0068-destroy-runs-alchemy-in-process.md)): it loads the app's converge entry before anything else, locates each container, calls `lower()` with the located containers, an empty preflight payload map, the caller's credentials and the graph's node addresses, and plans and applies in the calling process. It reports the same steps as `deploy`, without `preflight`, and its events are redacted the same way. Its teardown and container removal run only after the converge applied. No command writes `.prisma-composer/alchemy.run.ts` or an app configuration file, and none starts the Alchemy CLI. Alchemy's state lives in the process's working directory — tool state lives where you run the tool, like any other CLI (ADR-0004). Before it creates anything, `deploy` refuses a plain value Load read that contains a known secret (`CONFIG.SECRET_AS_PLAIN_VALUE`), because that value goes to the platform as plain configuration. `destroy` sends no configuration and makes no such check.

The pass that assembles a service is the same pass that lowers it, so the
correlation between services and their built bundles never exists as
user-facing configuration — it is computed and consumed in one motion.

## Environments and containers

An app deploys to a named **environment**, chosen at deploy time and never
authored in the topology
([ADR-0059](../90-decisions/ADR-0059-a-deployment-environment-is-called-an-environment.md),
ADR-0024). Every environment has a name, and core treats every name alike: it
never compares one with `production` or `dev`. The names a user doesn't type
are command defaults: `prisma deploy` and `prisma deploy list` default
`--environment` to `production`, and `prisma dev` defaults it to `dev`. The container
key is `{ appName, environment }`, and the extension preflight and teardown
inputs carry the same `environment`.

- **Containers.** Any extension whose platform has platform-side containers —
  infrastructure a service deploys *into*, which must exist before Alchemy
  runs and which Alchemy itself never creates or destroys — supplies a
  `container` descriptor
  ([ADR-0038](../90-decisions/ADR-0038-containers-are-an-extension-descriptor.md)).
  The CLI resolves every configured extension's container before Alchemy runs
  (pipeline step 8) and holds each result as an opaque value.
- **Containers reach the lowering as values.** `deploy` and `destroy` hand each resolved container to `lower()` directly. `prisma dev` sends each container to its converge's worker thread in the text form the extension's `serialize()` produced, in memory, and the worker calls the same extension's `deserialize`. An extension never touches `process.env` for its container: it receives it as a parameter everywhere. Preflight payloads reach the lowering the same way (`LowerOptions.preflightPayloads`) and each extension reads its own as `LowerContext.preflight`. Both options are required; `destroy` passes an empty payload map.
- **State rides the container.** `PrismaAppConfig.state` names its owning
  extension; core hands that extension's own resolved container to
  `state.create()`, so the state layer is built from it rather than from the
  environment.
- **Destroy is explicit.** The `destroy` operation requires an `environment`, and production is `environment: 'production'`; a call without a non-empty name fails with `DEPLOY.ENVIRONMENT_REQUIRED`, so an omitted name can never silently tear down production. `destroy` resolves find-only (no container is ever created); after the destroy converge applies and after every extension's `teardown` has run, the CLI removes each resolved container. That two-loop order — every teardown, then every removal — is what guarantees every extension's teardown runs against a still-live container.

**Prisma Cloud's own containers** are its app's **Project** and the environment's **Branch**. The Project is found by its `logicalId`, the app name. The environment `production` is the Project's default Branch, found by `isDefault` (never by `role`): its resources carry no `branchId`, its Build carries no branch reference, and destroy never deletes that Branch. Any other name is the Branch whose `gitName` is that name. Project and Branch are created if absent on deploy and never created on destroy. A name other than `production` whose `gitName` lookup returns the default Branch (such as `main`) is refused: it would be production under a second name, and destroying it would tear production down. Each environment's deploy state lives behind the platform state API, scoped to its Branch. See [ADR-0023](../90-decisions/ADR-0023-a-prisma-app-is-one-project-a-stage-is-a-branch.md) (an app is one Project, an environment is a Branch), [ADR-0024](../90-decisions/ADR-0024-a-stage-is-a-deploy-time-environment-resolved-to-project-and-branch.md) (how an environment resolves to its Project and Branch), and [ADR-0045](../90-decisions/ADR-0045-deploy-state-lives-behind-the-platform-state-api.md) (deploy state behind the platform state API, per Branch).

## Build ownership

Per ADR-0005, the CLI initiates no user builds. The contract is that built
output exists first — `turbo run build && prisma deploy`, or whatever the
user's tooling does. Assembly *consumes* that output and applies the
framework's envelope:

- **The wrapper** (all kinds): the service module bundled to `main.mjs` with a
  fixed, internal bundler invocation — the framework's boot protocol, never
  exposed to users, never part of their build.
- **Framework normalization** (per kind): e.g. making a Next standalone tree
  self-contained (hoisted `node_modules`, static assets, `public/`, the
  runtime-autoinstall guard). Deterministic file-shuffling, not compilation.

The extension's `package()` descriptor SPI then wraps the assembled dir in its
platform envelope (bootstrap, manifest, deterministic tar), unchanged from the
current model.

## Contracts this introduces

One seam, uniform for every node kind — the **extension seam** (ADR-0017):
the `deploy` section of the app's `prisma.config.ts` statically imports each extension's control
descriptor, and deploy tooling looks up control-plane behavior by the data
every node already carries:

- **Nodes are pure data.** A node carries `extension` (the extension's package
  name) and `type` (its node ID within it); a build *descriptor* carries the
  same pair plus its path fields. A build written in an authoring module carries `{ extension, type, module, entry }`: where the user's build puts its output, never how to produce it, with `entry` and any kind-specific path resolved relative to `dirname(module)`. A build written in `prisma.config.ts` itself, such as a template Service's `commands` build, has no `module`: its paths resolve against the folder of `prisma.config.ts`, which `assemble` and `serve` receive as `configDirectory` (ADR-0004).
- **Registries route everything.** Services, resources, and build descriptors all resolve the same way: `extensions[x.extension].nodes[x.type]`. A community extension works with zero changes anywhere — the app imports its descriptor in the config. Heavy control-plane code lives only in `/control` entries, which nothing reachable from app code imports. The assemble entry's contract is `assemble({ build: descriptor }) → { dir, entry, watch? }` (`@prisma/composer/deploy`'s `AssembleInput`/`Bundle` — defined once there, imported by every adapter and by `@internal/assemble` itself).
- **`@internal/assemble`** owns the orchestration this seam drives: routing
  every service node in the loaded graph to its registry's assemble entry
  (one bundle per full address — the root is always a Module). The CLI is
  its first consumer; the programmatic control API is its second —
  `@prisma/composer/control`'s typed `deploy`/`destroy`/`dev`/`log`
  operations, implemented in `@internal/cli`'s `src/operations/` with the CLI
  as a thin renderer over them
  ([ADR-0043](../90-decisions/ADR-0043-the-control-subpath-is-the-programmatic-deploy-surface.md)).
  So assemble's public surface carries no CLI
  concepts (no argv/usage anything). It throws its own `AssembleError` — a
  structured error with `ASSEMBLE.*` codes (ADR-0044) — which the CLI
  renders like any other structured failure (the destroy path re-codes an
  assemble failure to `DEPLOY.BUILD_REQUIRED` with the original as `cause`).

## Error surface

The CLI's quality lives in its errors; each failure is a structured error with
a dotted `NAMESPACE.SUBCODE` code (ADR-0044) rendered as
`✖ summary (CODE)`, with Why/Fix/Where lines whenever the error provides
them:

| Failure | Error tells the user |
| --- | --- |
| Default export isn't the app's root | to build it with `appRoot()` |
| Default export is a service | to provision the service inside an `appRoot()` root |
| Unwired dependency slot | which input, and to deploy the composing Module |
| Two nodes take one provision id in one module (`COMPOSE.GRAPH_INVALID`) | both nodes: the one already at the id and the one that takes it too, and to pass `id` to `provision()` |
| A service's per-key param is bound to a source, such as a platform variable node's value, through a cast (`COMPOSE.GRAPH_INVALID`) | the service, the param and the source, and to bind the value to a field of the service's input instead |
| A module that is not an `appRoot()` root provisions a platform variable node through a cast (`COMPOSE.GRAPH_INVALID`) | the module and the node, and to provision it in the app root and pass its value down |
| Missing `deploy` section in `prisma.config.ts` | what the section must contain (ADR-0049) |
| Old `configPath` field in the section (`CONFIG.FIELD_RETIRED`) | to move `extensions` and `state` into the section and delete the old file (ADR-0049) |
| Old `prisma-composer.config.*` beside `prisma.config.ts` (`CONFIG.FILE_RETIRED`) | the same fix (ADR-0049) |
| Node `(extension, type)` not covered | the extension to add to the `deploy` section |
| Missing extension env | the exact variable(s) the extension factory needed |
| Built output missing | the expected path, and "run your build" |
| An extension's graph check refuses the graph (`COMPOSE.GRAPH_INVALID`) | the extension's message: for Prisma Cloud, a platform variable declared by two nodes, a name used by both a plain platform variable node and a root input field, or a node bound as a service's whole input, naming the variable and every address involved |
| A platform variable a service needs has no value (`DEPLOY.PREFLIGHT_FAILED`) | each variable, the service and field that reads it, and the `prisma project variable add` command that sets it in the variable group the branch receives |
| Prisma Cloud cannot say which variables the branch receives (`DEPLOY.PREFLIGHT_FAILED`) | the call, the branch, and the HTTP status and body or the error |
| A platform variable the app reads is managed by Prisma Cloud (`DEPLOY.PREFLIGHT_FAILED`) | the variable, and to rename it in the app |
| Root's input refused by its schema | the schema's messages, and that a root's input is the app configuration for the environment |
| A config adapter throws or returns something other than an object (`CONFIG.ADAPTER_FAILED`, `CONFIG.ADAPTER_INVALID`) | which list and position, and the fix |
| The deploy would delete a database or bucket nobody named (`CLI.CONSENT_REQUIRED`) | the first ten with their address and ID, and how many more; why they would go, how to keep them, and the commands that delete them, where the extension gives one. The error's `meta` lists all of them |
| `--delete` names something the deploy would not delete (`CLI.CONSENT_UNUSED`) | which value, before anything is applied |
| The deploy would delete a database or bucket the app still uses (`DEPLOY.LIVE_DATA_AT_RISK`) | which one, that nothing was changed, and the setting to undo or the row of the deploy state to correct |
| Alchemy's plan or apply failed (`DEPLOY.ENGINE_FAILED`) | the errors Alchemy failed with |
| Ctrl-C during the plan or apply (`DEPLOY.INTERRUPTED`) | to deploy again; the lease is already released |
| `deploy`, before anything is created, or `prisma dev`, before it converges: a root input value, or under `prisma dev` a plain platform variable's value, holds a known secret (`CONFIG.SECRET_AS_PLAIN_VALUE`). `destroy` does not make this check | which root input field, or under `prisma dev` which plain platform variable, holds a known secret, and the secrets key whose value matched, never the value; a secret of eight characters or more counts anywhere in a value, a shorter one only as the whole value. The fix: `Pass the value of the platform secret "<name>" to where this value is used, or give this plain value text that does not contain the value of "<name>".` For a plain platform variable under `prisma dev`, the fix is to keep the secret's value out of the variable or give the variable a different value |

## Out of scope (designed around)

- **A build command** — and with it any build-command convention or override.
- **Topology emission** — the serialized-topology artifact for agents/tooling;
  when it lands it must strip the machine-specific `build.module` (ADR-0004).
- **Freshness checks** — detecting stale (not just missing) built output.
- **Entry discovery** — the root comes from the config's `app` or `entry`, or `--entry`;
  with none of them, the command fails with `CONFIG.ENTRY_MISSING`. Nothing searches
  the directory for an entry module.

## CLI behavior notes

- `destroy` warns when `<cwd>/.alchemy` is missing or empty before invoking
  alchemy — the likely causes (wrong directory, nothing ever deployed) mean
  "nothing to do here", not an error; the warning makes the wrong-directory
  case visible instead of silently succeeding (see ADR-0004's state rule).
- Alchemy has its own word, **stage**, for the scope of its deploy state,
  and its own `--stage` flag. On Prisma Cloud the Alchemy stage is the
  resolved **PDP branch id** (TML-3157): after container resolution, the CLI
  reads `alchemyStage` from the state-owning extension's container (the
  extension named by `config.state.extension`) and passes it as Alchemy's
  `--stage` — the environment's Branch id, which for `production` is the
  project's default Branch id. This pins the deploy-state scope to the Branch
  instead of Alchemy's `dev_$USER` default, so it never varies by machine.
  Alchemy is ALWAYS given an explicit stage (`stage` on `Alchemist.plan`): the
  container-supplied `alchemyStage` when there is one, else the environment
  name. Every environment has a name, so there is always a value.

## Known limitations

- **`destroy` requires an app that builds.** The `destroy` operation runs the same preparation as deploy, which assembles every service. For a template Service that runs its install and build commands. So the app must build before it can be torn down, and the destroy-path error says so. Alchemy's destroy plan never runs the stack program, so the bundles are not read. Skipping assembly on a destroy is an open follow-up.
- **Native addons don't survive wrapper inlining.** A service module
  importing a package with native bindings (`.node` files — better-sqlite3,
  sharp, …) gets its JS inlined but not the binary, failing at boot rather
  than at assemble. Detecting addon-bearing deps and failing loudly at
  assemble is a follow-up; until then, keep client factories to pure-JS
  drivers (or bun built-ins, which stay external).

## Related

- [`core-model.md`](core-model.md) — how core loads an app and calls the
  extensions, which the CLI drives.
- [`../03-domain-model/core-and-targets.md`](../03-domain-model/core-and-targets.md)
  — the core/pack split the pack CLI seam extends.
- [`../90-decisions/`](../90-decisions/) — ADR-0003 … ADR-0006.
- [ADR-0023](../90-decisions/ADR-0023-a-prisma-app-is-one-project-a-stage-is-a-branch.md)
  / [ADR-0024](../90-decisions/ADR-0024-a-stage-is-a-deploy-time-environment-resolved-to-project-and-branch.md)
  — environment, Project, and Branch semantics, under the old word "stage"
  (§ Environments and containers).
- [ADR-0059](../90-decisions/ADR-0059-a-deployment-environment-is-called-an-environment.md)
  — the term is environment.
- [ADR-0038](../90-decisions/ADR-0038-containers-are-an-extension-descriptor.md) — the container descriptor and the opaque container value (pipeline steps 8 and 10, § Environments and containers).
