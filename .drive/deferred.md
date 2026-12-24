# Deploy CLI MVP — Deferred items

- **Destroy without a build.** The programmatic `destroy` operation
  (`cli/src/operations/execute-deploy-destroy.ts`) evaluates the same stack
  program as deploy, so it refuses to run until the app is built. Investigate
  whether `alchemy destroy` can run the generated stack with placeholder
  bundles (does destroy-time evaluation invoke the pack's `package()`?).
  Needs live credentials. Origin: S3 review finding #1; MVP documents the
  build-first requirement instead.
- **Assemble-time native-addon detection.** The catch-all wrapper inlining
  ships a `.node`-bearing dep's JS without its binary → boot failure. Detect
  and fail loudly at assemble, or keep known-native packages external and copy
  their binaries. Origin: S3 review finding #3.

# Authoring layer — deferred at project close (2026-07-09)

## Capability backlog (later projects — from the authoring-layer roadmap)

- **In-memory/mock contract bindings** (next up): bind a consumer's contract
  slot to a co-located handler or test mock instead of a network client —
  tests + local dev without deploy. Design pass first (where the binding
  decision lives in wiring).
- **DIP swap** (replace a dependency by interface); **structural
  `satisfies`**; **gRPC/WS contract kinds**; **PDL authoring**; **contract
  errors**; **distributed spec compare**.
- **Platform-sourced secrets wired to DI**; **provisioned credentials →
  transient platform secret** (avoid credentials in state — ADR-0009 notes
  the standing concern).
- **Deterministic Next-standalone artifact** (BUILD_ID non-determinism →
  Next services re-version on unchanged redeploys).

# RPC service keys — deferred at project close (2026-07-16)

Shipped: ADR-0030 (every RPC binding carries an auto-provisioned per-binding
key; `serve()` 401s a caller without one) and ADR-0031 (the generic mechanism —
an opaque branded `ProvisionNeed` resolved through the target's `provisions`
registry). What we deliberately didn't do:

- **Cross-extension provisioned edges.** An edge whose consumer and provider
  belong to different extensions fails closed (`crossExtensionProvisionError`).
  The real shape is a cross-target contract (who mints, who validates) and there
  is no second target to design it against. ADR-0031's registry +
  resolve-against-the-consumer's-extension rule is chosen so lifting this adds a
  code path, not a redesign.
- **More than one provisioned param on one connection** — also fails closed
  (`multipleProvisionedParamsError`). One edge mints one value keyed by
  `${consumer}.${input}`, so a second need on the same connection would silently
  take the first's value under the first's brand. If a second need ever appears,
  design per-param keying (note: that churns the `servicekey-${edgeId}` resource
  id, so it re-mints keys).
- **Rotation UX.** Rotation is "remove the binding (or destroy the stack) and
  redeploy" — no rotate command, and no way to rotate without a redeploy.
- **Per-method / per-contract authorization.** The key authorizes at the service
  level: any valid key reaches every method the service exposes. Splitting into
  two services is the workaround (operator: out of scope, "easily mimickable by
  creating multiple RPC contracts").
- **Publishing the provisioning SPI.** `provisionNeed` / `ProvisionNeed` /
  `ProvisionerDescriptor` live in `@internal/*`, so only first-party authoring
  kinds and targets can use ADR-0031's mechanism. This is *consistent* with
  secrets — `secretSource` is equally internal — so it's not a regression; if
  third-party extensions ever land, both SPIs publish together.
- **Security: a service with no accepted-keys variable accepts every caller.**
  `serve()` reads `COMPOSER_RPC_ACCEPTED_KEYS` straight from the environment
  (`packages/0-framework/2-authoring/service-rpc/src/serve.ts`; the set is read
  by `checkAcceptedKey()` in
  `packages/0-framework/0-foundation/foundation/src/accepted-keys.ts`). Absent or empty means "unprovisioned: local or test", and
  every request passes; `"[]"` means "deployed with no wired callers", and
  every request is refused. So a target that forgets to set the variable
  ships a service that accepts anyone, instead of one that refuses everyone.
  Keys of raw HTTP connections already refuse when their variable is absent.
  Mock/in-memory bindings rely on the same pass-through today, because a mock
  binding has no edge and no minted key. Fix: make enforcement the default
  and have local/test runs opt out explicitly, then design the mock-bindings
  slice against that. Related: the variable's name is spelled separately in
  two packages (`RPC_ACCEPTED_KEYS_ENV` in service-rpc, `RPC_ACCEPTED_KEYS`
  through `configKey` in the target's `service-keys.ts`). A rename on one
  side already fails the cross-package test that pins the two spellings
  together (`target/src/__tests__/extension.test.ts`, "writer and reader
  cannot drift"); sharing the constant would still remove the duplication.
  Origin: forcing-function-apps streams-binding audit, 2026-07.
- **Wired egress: mount an rpc port only if something is wired to it.**
  Today `serve()` mounts every rpc port of a service under one flat
  `/rpc/<method>` route, with one accepted key set for the whole service, so
  method names must be unique across ports and a key for one port reaches
  every port. The settled direction (Will, 2026-07-23): a port exists on the
  network only when a consumer is wired to it, it accepts only those edges'
  keys, and public exposure becomes an explicit binding the root supplies.
  The platform gives a Compute version one port and one public URL, so v1
  would be per-port path prefixes on the one listener. The design as settled:
  - An unwired port is not key-protected; it is absent (404).
  - Lowering mints a mount table per service: for each wired port, a path
    prefix from the port name (`/session`, `/admin`) and that port's edge
    keys. The provider reads the table from config. The consumer's `url`
    connection param is minted with the prefix already in it, so consumers
    never change.
  - `serve()` splits into a protocol-blind router that matches the prefix,
    checks the mount's keys and hands the request to that port's server.
    rpc is one kind of port server; Better Auth's HTTP API is another.
  - Public exposure is the only new authoring: a binding the root supplies
    at `provision()`, like a platform secret. A surface with no binding, public or
    in-graph, is not served. For auth, the recommended wiring gives the auth
    service no public surface at all; the storefront proxies to it.
  - `authProxy()` needs two changes with it. Its key is a kind of its own already (`httpConnectionKey()`, stored in `HTTP_ACCEPTED_KEYS`), so it opens no rpc method; when each port has its own keys, that set becomes the `api` port's, and the check that proves a visitor's address (`authFetchHandler` in the auth module) moves to the router. And the proxy overwrites the whole path of `url` with the visitor's, so it would drop a path prefix minted into `url`.
  Rationale in `docs/design/10-domains/auth-module.md`. The full design
  record (spec, rejected alternatives) is on branch
  `claude/wired-egress-project` under `.drive/projects/wired-egress/`.

# Prisma ORM data contract — deferred at project close (2026-07-12)

- **Multi-contract / contract-space extension** — full design preserved in
  ADR-0022 §Alternatives ("Deferred, not rejected"). Prerequisite spike before
  pickup: confirm Prisma ORM handles multiple peer app-authored spaces in one database
  end-to-end (Prisma ORM ADR 212's monorepo-aggregator case).

# Config params — deferred (2026-07, PR #41 review)

- **HTTP ingress should be a declared capability, not a reserved `port`
  param.** `compute()` reserves a `port` config param (default 3000) that the
  service reads to bind its server and deploy reads for `portMapping.http`
  (`packages/1-prisma-cloud/1-extensions/target/src/compute.ts`). The listen
  port is a platform runtime binding, not user configuration. Instead: the
  service declares that it serves HTTP, the platform supplies the bind
  address at runtime, and deploy derives `portMapping` from the declaration.
  Not a `deps` entry, since nothing in the graph is on the other end. Likely
  its own ADR.

# Composition — deferred (2026-07, PR #39 review)

- **One `ControlClient` for `(extension, type)` lookups.** Three places look
  up an extension descriptor by `(extension, node type)` on their own:
  `core/src/control/deploy.ts`, `cli/src/validate-coverage.ts` and
  `assemble/src/assemble-services.ts`. Replace them with one in-memory client
  that performs control-plane operations, not a state map. Open design.

# Prisma Cloud resources — deferred (2026-08, provider adoption)

These are changes to our own copy, `packages/1-prisma-cloud/0-lowering/prisma-provider`.

- **Make App deletion wait longer for a 409, or drain the App's deployments before deleting it.** `destroyApp` in `src/ComputeLifecycle.ts` waits about 3.75 seconds in total; the provider Composer wrote before it used Alchemy's retried for up to 5 minutes. The case to watch is destroying an environment that served traffic a few seconds earlier: its deployment can still be shutting down, and the platform then refuses to delete the App.
- **Clean up after an interrupted create of a Deployment or a bucket access key.** If a deploy stops after the platform created one but before the deploy state recorded it, the next deploy creates another, and the first is left behind.
- **Export `PrismaUploadClient` from `src/exports/index.ts`.** The deployment resource uses this HTTP client for artifact uploads and nothing else. Because it is not exported, `@internal/lowering` can change how uploads are sent only by changing the `HttpClient` that every request uses.

# Build reporting — deferred (2026-10, ADR-0051 follow-ups)

- **The display-name fallback can adopt another app's Project.**
  `resolveProject` in `packages/1-prisma-cloud/0-lowering/lowering/src/container.ts`
  falls back to matching Projects by display name when none has the app's
  `logicalId`. That fallback also matches a Project that already carries a
  different `logicalId`. It should only consider Projects with no
  `logicalId`.
- **Document recovery from a duplicate-`logicalId` 409.** A deploy that lost
  its state hits a 409 when it recreates an App, Database or Bucket whose
  `logicalId` already exists; Composer never adopts the existing row. No doc
  says what to do.
- **Ask pdp to change the branch-topology spec's example.** Its worked example
  uses `catalog-db` as a node `logicalId`. Composer cannot produce that
  address (below the root, addresses contain only letters, digits and dots),
  and it reads like an Alchemy resource ID. Ask for `catalog` instead.

# Auth module — deferred (2026-07/09)

- **The embedded export never shipped.** `createEmbeddedAuth()` (`./embedded`),
  which runs Better Auth in the consumer's own service with the same
  `buildAuthOptions()`, was the auth project's slice S4 and was not built.
  The package README still says "Arrives with slice S4". Design in
  `docs/design/10-domains/auth-module.md`.
- **`composeServiceFetch` matches the public prefix as a plain string.**
  `/api/auth` also matches `/api/authorize`. Match on a path-segment boundary
  (`packages/0-framework/2-authoring/service-rpc/src/compose-fetch.ts`).
- **Behind a CDN or a gateway, all visitors still share every auth rate limit, so one person can keep everybody from signing in.** `authProxy()` reports whoever connected to the app, which is then the CDN or the gateway (ADR-0054's own example of a gateway included). The intended form is an option that names the visitor's address, `authProxy({ clientAddress })`. It has to settle how the app knows that a request came through the CDN: the app's own public URL stays reachable, and a header such as `CF-Connecting-IP` can be forged there.
- **There is no sign-in limit per account.** Somebody who guesses one account's password from many addresses gets a counter for each. A limit per account would be an addition, not a replacement for the one per address: alone, it would let one visitor try many accounts, and lock a chosen person out.
- **The four auth paths without a rate limit could have one again.** `/get-session`, `/token`, `/jwks` and `/sign-out` are open to direct callers without limit, and most cost a database query. They lost their limit when all visitors who came through an app shared one counter. Each visitor now has their own, except behind a CDN or a gateway and for calls the app's server makes itself, such as reading a session for a page; a new limit must not refuse those.

# Forcing-function apps — deferred at shelving (2026-07)

- **Upstream the open-chat `@prisma/streams-server@0.1.11` performance
  patch.** open-chat patches the server for parallel bootstrap of segment
  heads (`STREAMS_BOOTSTRAP_HEAD_CONCURRENCY`) and an AbortController that
  honours `DS_OBJECTSTORE_TIMEOUT_MS` in the R2 client. Composer's streams
  module pins 0.1.11 unpatched: correct, but cold-start bootstrap is
  sequential. Make it a minimal PR to prisma/streams, not a vendored copy.
  Same PR: `withTimeout` in the server's `src/util/retry.ts` never clears its
  losing timer, so the process lingers up to `DS_OBJECTSTORE_TIMEOUT_MS`
  after SIGTERM.
- **Streams wiring checks only the kind.** `streamsContract.satisfies` is
  `required.kind === 'streams'`. Two consumers with conflicting typed stream
  definitions are not caught at wiring, only when one reads the other's
  events.
- **The datahub live deploy and cutover never happened.** The datahub port
  (branch `claude/prisma-app-port` in prisma/datahub) was proven by a graph
  test and a local boot, but never refreshed to the current packages,
  deployed with real credentials, or cut over. Needs operator credentials.

# Emulator commands — deferred at project close (2026-10-21)

Shipped: `prisma dev url`, `prisma dev stop`, `prisma dev --detach` and
`prisma emulator list` (Composer 0.32.0, `prisma@8.0.0-rc.24`). The design is
ADR-0052 (Composer maps its nodes to emulator instances per directory) and
ADR-0053 (the commands). What we deliberately didn't do:

- **A deployment that arrives while its instance is being deleted can start a
  process the emulator no longer tracks.** Same race as an app delete in the
  Compute emulator.
- **`env.json` in `.prisma-composer/dev/` is shared by every app run from a directory, and `--fresh` wipes it.** One app's `--fresh` can drop rows another app in the same directory needs on its next redeploy. Making it per app, like bucket objects (`buckets/<app>/<bucket>/`), would fix it.
- **`[dev]` notices bypass the CLI engine's output.** The emulators hook
  writes `[dev] compute emulator ready`, the port-change line and the
  app-switch line with `console.log` to stdout, so they land among a piped
  `prisma dev`'s data lines and inside `--json` frames. Fixing it needs a
  channel for the local target's hooks to report through the engine.
- **`prisma dev url` doesn't retry an emulator that is briefly unreachable.**
  `prisma dev` and `prisma log` use `withEmulatorRetry`
  (`cli/src/operations/emulator-retry.ts`); `dev url` should too.
- **`prisma dev url` loads the config's extensions, and so Alchemy, to read
  one JSON file.** It only matters when a script calls it in a loop.
- **`prisma dev url` and `prisma dev stop` in a directory with no
  `prisma.config.ts` fail with two stacked config-section errors instead of
  `DEV.NOT_STARTED_HERE`.** The commands declare that they need the `composer`
  config section, so the CLI engine refuses them before the operation can say
  that `prisma dev` never ran here. Either the commands stop requiring the
  section, or the engine's missing-config error names the real requirement.
- **`prisma deploy` and `prisma dev --detach` print no data lines to a
  pipe.** The deploy engine runs as a delegated child that inherits stdout, so
  its log would share the pipe with the data. Once a delegated child's output
  stops sharing stdout, give `deploy` one line per deployed node (address and
  public URL) and `--detach` one line per service (address and URL). Until
  then, scripts use `prisma dev url <address>` after `--detach` returns.
- **A run-then-stop mode for CI: `prisma dev --exec "<cmd>"`,** like Firebase
  `emulators:exec`. It would bring the app up as `--detach` does, run the
  command, stop the app and exit with the command's code.
- **ORM commands print nothing to a pipe.** The `prisma` CLI now gives a
  piped stdout plain data, and each command needs data lines in its owning
  repo (`@prisma/orm-toolchain`): `migration list`, `migration ref list`,
  `migration status`, `migration log`, `migration show`, `migration plan`,
  `migration new`, `migration check`, `migration graph`, `migration ref set`,
  `migration ref delete`, `contract infer`, `contract format`, `db init`,
  `db schema`, `db sign`, `db update`, `db verify`, `db migrate`, `orm init`. (`contract print` is not on the list: it already writes
  the contract to stdout, so a pipe gets data from it.)
- **The `prisma` CLI's "agent skills out of date" notice names
  `@prisma/orm-postgres` in projects that don't use it** (prisma/prisma-cli).
- **Removing instances and their data, and `prisma emulator start` /
  `stop`.** A deleted worktree leaves its stopped instances' records and
  Postgres data on disk, holding their ports. Planned for the emulator
  start/stop project.

# Node addressing — deferred (2026-10-22)

- **`prisma deploy delete @<stage>:<address>`: tear down a subtree.** Not built: `project delete`, the `destroy` operation and platform deletes by address cover every teardown scenario we found. Its only own jobs are emptying a stage while keeping its Branch (equivalent: `destroy`, then redeploy) and resetting one module (equivalent: a few platform deletes, then redeploy). Design if it is ever needed: follow containment (the node and everything its modules provisioned), not dependency edges; delete compute before data and wait until each instance can be deleted; list nodes outside the subtree that depend on it and warn without blocking; leave the stored topology and deploy state alone so the next deploy rebuilds it; a subcommand of `deploy`; production must be named explicitly. Origin: node-addressing design discussion.

# Node addressing — deferred at project close (2026-10-28)

- **Stage removal through the platform: a cascading Branch delete in the Management API and `prisma branch delete`.** Canceled by Will, 2026-10-27: it is not about addresses. pdp-control-plane's Branch spec also records a decision against a cascading Branch delete. Removing one environment stays the `destroy` operation. Origin: node-addressing plan.
- **Remove CI's `deleteProjectDeep` workaround** in `scripts/ci-cleanup-utils.ts`. It retries `project delete` after a 409 caused by live compute, which the platform no longer returns: `project delete` succeeded while services ran in the node-addressing QA. Not done because it is CI cleanup, not addressing. Origin: node-addressing plan.


# Public URLs — deferred at project planning (2026-10-27)

- **Follow-on project `module-input`.** The second half of ADR-0061 and ADR-0062, left out of the public-URLs project because none of its scenarios need it: a spike proving a module body can hold `input.someKey` as an opaque typed reference, pass it where a value is accepted, and get a clear error on reading or branching on it; `module()` taking `input` in place of `params` and `secrets`, the root declaring it, `paramNeed()` and the module form of `secret()` going, the shipped `auth()` and `email()` modules and the examples migrating; `resolve([input.a, environment.name], ([a, name]) => …)` with `a` typed from the schema; the `config` field on the `composer` section with adapters merged by top-level key, later wins, and `dotenv()` first. Builds on the public-URLs project's `resolve()`. Origin: public-URLs design discussion; Will put config adapters off the critical path.

## Public URLs — deferred, 2026-10-28

- **An environment named `main` resolves to the production Branch.** `production` finds the Project's default Branch by its flag; any other name finds a Branch by git name, and the default Branch's git name is `main`. So `--environment main` and `production` share one Branch and one deploy state. This predates the public-URL work (it exists today with `--stage main`) and is left as it is; a fix would refuse an environment name whose Branch is the default Branch and point at `production`.

# dev-secrets-from-env — deferred (2026-10-23)

- **Alchemy state stores resource props as given, including redacted values.** A service's secret environment values are among them, through the `triggers` prop and the `EnvironmentVariable` rows. This holds for the local `.alchemy/state/` files and for hosted state: Alchemy's state client unwraps `Redacted` values before it sends them (`encodeState`, checked in 2.0.0-beta.87). The platform encrypts the stored rows, but reading them through the API gives the plain values. Decide how to keep secrets out of resource props. Origin: dev-secrets-from-env review round 2.
- **The compute emulator saves each deployment's full environment, secret values included, in its machine-wide `instances.json`** (mode 0600). `prisma dev` reads values fresh each run, but the last values stay on disk. Decide whether the emulator should keep the environment only in memory. Origin: dev-secrets-from-env review round 2.
- **A rebuild during a `prisma dev` session skips the dev preflight.** It reuses the payload from session start, so a secret added to a binding mid-session is not checked or left out. Fix: run each local target's preflight again in `rebuild` and rebuild the invocation from its payload. Existing behaviour before this slice. Origin: dev-secrets-from-env final review (C02).
- **The reproduce command printed after a failed converge carries neither the preflight payload nor the container variables.** Re-running it by hand sends unset optional secrets as pointers and every trigger member as `'?'`. Fix both together.
- **`scopedEnvRows` and `pointedVariableNames` match env rows by address prefix,** so a service at `shop` also reads the rows of `shop.billing` and gets its param values. It over-shares one value and breaks nothing.
- **The Prisma Cloud wire-format helpers are copied into `@internal/local-target`:** `servicePortEnvKey`, `ownEnvKeyPrefix` and the new pointer formats (`$secret`, the param pointer prefix, the `INPUT` key). They were not moved to `@internal/lowering` because the serializer runs inside deployed services (the shared plane) and `@internal/lowering` is control-plane only; a shared-plane wire-format module at the lowering layer would fix it, modelled on `packages/1-prisma-cloud/0-lowering/s3-protocol`, a shared-plane package at the lowering layer. `dev-pointed-variables.test.ts` checks the pointer formats agree meanwhile.
- **Tag the deploy preflight payload too** (for example `deploy:`), so both kinds are explicit on the wire. Do it with the deploy optional-secret fix above, which changes deploy anyway.
- **Rename the persisted `<name>:updatedAt` trigger member** to match `pointerVersion`. It redeploys every hosted deployment once, so do it only together with a deploy change that already accepts one redeploy.
- **Remove `removeRetiredSecretsFile`** (it deletes the `secrets.json` older `prisma dev` versions wrote) once no supported `@prisma/composer` release older than the one shipping this slice is in use: at the next major release, or three minor releases after this one, whichever comes first.

## Public URLs — deferred, 2026-10-29

- **Composer publishes a hostname's DNS records through an adapter.** An option on the Prisma Cloud extension naming a DNS provider, lowered to the Alchemy DNS adapter, publishes the ownership TXT record and the CNAME the deploy would otherwise print. The records are already outputs of the Alchemy RoutingUrl resource and of the `DeployedEntity`. Origin: public-URLs design discussion with Will, prompted by alchemy-run/alchemy#2701.
- **`prisma deploy list` shows a public URL with no platform id and no URL.** `deployed-nodes.ts` in `@prisma/composer-cli` joins each topology node to its platform row by `logicalId`, and a `Prisma.CustomDomain` row carries none. P2's RoutingUrl row carries the node's address as its `logicalId`; add a `public-url` case then, reading the row's hostname. Origin: public-URLs slice P1.
- **The deploy output does not say which services have no public URL but are still reachable at their platform hostname** (ADR-0060). Saying so needs the output to know which nodes are public URLs. Do it with P3, when the platform hostname becomes opt-in and the message changes anyway. Origin: public-URLs slice P1.
- **A deploy that dies after the platform creates a custom domain, but before Alchemy records it, cannot finish.** The next deploy finds the domain on the service and `Prisma.CustomDomain` refuses it as not its own. P2's RoutingUrl row carries the node's address as its `logicalId`, so the resource finds its own row and adopts it. Until then the user deletes the domain in the Console and deploys again. Origin: public-URLs slice P1 code review.

# Values — deferred (2026-10-29)

- **`ServiceNode.inputs` and `InputRef` keep the retired port word** (the decision that a node depends on an interface or exposes one). Both are inside core and the extensions; rename them to `deps` and `DepRef` when a change already touches every reader, since `inputs` on a node is read by the Prisma Cloud extension and the local target.

- **`resolveParam` in `control/deploy.ts` uses "resolve" for a different act** (picking a param's binding or default and validating it) than Load's resolving of values. Rename it, for example to `bindParam`, when that file is next touched.

- **Rename `Values<P>` to `ParamValues<P>` at the next breaking release.** `Values<P>` is the hydrated data of a node's params, exported from `@prisma/composer`. Since `Value<T>` became the type `resolve()` returns, the two names read as related when they are not. Renaming a public type breaks callers, so it waits for a release that already breaks them. Origin: public-URLs slice C1.
- **Move `PostgresResourceNode`'s `config` and `targetRef` into `props`.** A resource's configuration now has one home, `props`, which is the only place on a resource where Load resolves a value. The Prisma Cloud Postgres resource still carries its own fields, so a value cannot configure it. Origin: public-URLs slice C1.

# Alchemy footprint — deferred (2026-10-30)

Installed weight, largest first:

- **Our published source maps, 24 MB of the 36 MB `@prisma/composer-prisma-cloud` (0.43.0).** They are deliberate: [#447](https://github.com/prisma/composer/pull/447) made them lead from a stack trace in an installed package to our TypeScript, with the source embedded, and `scripts/check-published-source-maps.mjs` fails when one is missing. Before removing any, find out who relies on them, and whether declaration maps or the embedded sources can go without losing readable stack traces.
- **`@prisma/dev` ships PGlite files that `@electric-sql/pglite` also ships**, about 14.5 MB. That is an earlier count, not re-measured. The fix belongs in `@prisma/dev`'s packaging.
- **`prettier`, 11.4 MB.** It is installed because the Prisma ORM toolchain imports it eagerly. The fix is a change in the ORM repository.
- **`esbuild`, 10.6 MB.** Composer uses it only to build the boot wrapper. Switching to rolldown would pin rolldown to the version Alchemy uses; not decided.
- **`redis`, about 5 MB.** It is a required peer of `@effect/platform-node`. The fix is upstream in Effect.

Not install weight, but found in the same work:

- **Source paths in the published maps climb out of the package folder**, for example `../../../../1-prisma-cloud/…/src/x.ts`. In a user's install a stack frame therefore names a folder that does not exist, although the file name, line and embedded source are right. Rewriting the paths to stay inside the package is a separate change.

# Module input — deferred (2026-10-29)

- **`doppler()` and other secrets adapters.** `secrets: [doppler()]` beside `config: [dotenv()]`; only the default `environmentVariables()` ships with module-input.
- **Route run-time secrets to a secret store such as Doppler.** A source whose pointer names a Doppler key, dereferenced at boot by the target, with preflight checking and filling it. Core does not change.
- **A service whose ArkType 2 input schema has a secret field and any morph is refused at deploy.** ArkType 2 clones its input when the schema has a morph, `SecretBox` included, and the clone loses the box's private value. At boot `readInput` returns the schema's output, so `expose()` on the secret would throw. The serializer refuses such a schema with an error that names the copied secret (`packages/1-prisma-cloud/1-extensions/target/src/serializer.ts`). A fix for ArkType 2 needs `SecretBox` to survive the copy, which is a foundation change. ArkType 3 does not clone the box, so moving to it is a way out. Found by the module-input S1 spike; the S2 review showed that tagging the deploy sentinel only moved the failure from deploy to boot.
- prisma dev notices a changed adapter value only at the next rebuild, and then pauses. Watching the files an adapter reads would need adapters to name them.
- The deploy child reads the config pool again. Nothing checks that it got the values the CLI checked; a non-deterministic adapter deploys a graph the CLI did not validate.
- **Load no longer refuses slot fields on a module node built by another copy of core.** Load recognises a node by a global symbol, so it accepts a module node from a different copy of core. An app whose published module bundles a core older than 0.37, instead of declaring `@prisma/composer` as a peer dependency, hands Load a node with `secretSlots` or `paramSlots`. Load ignores them, and the module body fails with a bare `TypeError` reading `ctx.secrets` instead of a message naming `input`. If it is ever seen, the fix is a check in `loadModule` for an own `secretSlots` or `paramSlots` key. Origin: module-input S5 system-design review.
- **ArkType reports a missing wrapped field with both branches.** `type({ from: field(type('string')) })({})` says `from must be a string or an object (was missing)`, where the plain field says `from must be a string (was missing)`. ArkType words a missing key from its value's branch descriptions (`RequiredNode` reads `value.defaultShortDescription`), which ignore `describe()` and `configure()` on a union. Only a morph branch carries its own description there, and a morph makes ArkType copy the whole input whenever a pointer is present, which loses a `SecretBox`'s value. A root's fields stay plain, and a missing key in a typed module binding fails to compile. Origin: module-input S6 spec.
- **The check for a secret box lost to an ArkType copy lives in the Prisma Cloud serializer.** `refuseLostSecrets` in `packages/1-prisma-cloud/1-extensions/target/src/serializer.ts` runs a service's schema a second time with a stand-in box in place of each secret pointer, and refuses the service if a box loses its text. The problem it finds belongs to foundation's `SecretBox` and ArkType, not to Prisma Cloud. Prisma Cloud is the only target that serializes a service's input today. Move the check into core when a second target does. Origin: module-input S7 system-design review.
- **`SecretSourceUse.nodeKind`'s `'resource'` variant is never produced.** Since S8, Load refuses a secret in a resource's props, directly and through a `resolve()`, so no graph Load returns attributes a secret to a resource (`packages/0-framework/1-core/core/src/graph-types.ts`). Removing the variant changes a public type, which S8's plan did not cover. Remove it at project close-out or with S10's binding-type work. Origin: module-input S8 code and system-design reviews.

## Public URLs — deferred, 2026-11-02

- **Rename `name` to `id` on every node with an identity: services, resources and modules.** Do it after the public-URLs project; `publicUrl()` gets `id` now. ADR-0006 made a node's `name` a readable label for logs and errors, and kept identity separate: the provision ID passed to `provision()`. Commit `11936a1d` (2026-07-12) made the provision ID default to `node.name` for convenience, with no decision record; ADR-0051 later recorded that changing a name therefore changes identity and deletes a database's data. ADR-0057 then made logs, errors, the CLI and platform display names use the full address, so `name` no longer does its labelling job: below the root it is only the default provision ID. Write an ADR that supersedes ADR-0006's reasoning that names are diagnostic and keeps its other decisions (every node has an identifier, the root's is the app name, nothing is inferred from `package.json` or a directory). Keep `provision(node, { id })` as the override, which lets one definition be provisioned more than once. Update the principle in `architectural-principles.md` and the glossary's "Address and logical ID" entry. Leave `dependency({ name })` alone: it names a port, not a node. Decide separately whether `--name` becomes `--id`. Origin: public-URLs design discussion with Will.

# Platform variables — deferred at project close (2026-11-18)

The design is recorded in [the platform variables decision record](../docs/design/90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md).

## Waiting on the platform

Each needs a change to the Prisma Cloud Management API.

- **A platform record of which variables each service reads.** Composer's input documents already name them. The target would also send them to the platform, which could then deliver only those. Until then every deployment receives every row of its class.
- **A service scope.** Today a name resolves at two scopes, the project class and the branch, and preflight lists both. Will expects the platform to add a service scope. When the platform adds a service scope, preflight's existence check gains one list call per reader, and nothing else in the deploy changes. `prisma dev` gives each name one value from local files, so two readers with two values locally would need a local source per reader, decided when the scope exists.
- **A void value.** Let an operator set a variable to "deliberately nothing", so the deploy report stops listing an intended absence as not set. Today the platform refuses an empty value.
- **Workspace variables and rules.** Values shared across projects, with rules for which branches see them. Composer creates no platform variable values, so this needs nothing from Composer.
- **A topology entry for a platform variable node.** The platform's application topology has a fixed list of node kinds, owned by the Portal team. The node is not sent to it until the platform has a kind for it.

## Later Composer work

- **The publishable-location lint does not check every workspace member.** `scripts/lint-publishable-location.mjs` lists manifests by path globs that leave out `website/`, which is in the pnpm workspace. The promotion workflow takes its package list from `packages/9-public/` at the release's tag, and the publish workflow publishes every non-private workspace member. If `website/` ever became publishable, publish would ship it, promotion would leave it out, and the lint would not notice. Nothing is wrong today: `website/` is private. Fix by having the lint list members the way `publish-packages.mjs` does (`pnpm list -r`).
- **Destroying production deletes the operator's platform variables.** Destroying an app's production environment deletes its Prisma Cloud project, and with it every variable the operator set. The platform never returns a value, so an operator who kept no copy must make a new secret. Options: keep the project when it holds rows that are not Composer's, or warn before deleting. Needs its own decision about destroy.
- **An author-declared per-reader variable**, one that maps to the service scope the platform is expected to add, so that two readers of one name are guaranteed different values. Not built: where a value lives is the operator's choice on the platform, and nobody has a case that needs the author to force it. Wait for a real case.
- **A warning when the app names a variable another module expects under a different name.** Not needed: the deploy report lists every name with its readers, so a module wired to the wrong name shows up there.
- **An edge kind for "a service reads a platform variable".** Core's edges are dependencies ([the decision that a node depends on an interface or exposes one](../docs/design/90-decisions/ADR-0063-a-node-depends-on-an-interface-or-exposes-one.md)). The reads relation is one list on the graph, `Graph.valueReads`, not an edge, because adding an edge kind changes core's graph types and the platform's edge families at once. Reason to wait: nothing reads the relation as an edge; the deploy report and errors read the list.
- **`schema` on a platform secret.** A secret box whose content is not text is not defined. A platform secret binds to a `secretString()` field, which takes the box and does not check its text; checking a secret's content waits for a secret field that takes a schema for its content. Needs a generic box type first.
- **An explicit way to set platform variables through `deploy`.** The operator names the values and the environments they go to, and the deploy writes those rows. It needs its own design, and it must not copy local values implicitly.
- **Isolating a service's environment on Prisma Cloud** without a platform record of who reads what, for example by having boot remove the variables a service does not read. Not planned: it would hide variables an app reads directly from `process.env`.
- **Reading a deployment's logs from `prisma deploy`.** Composer does not tail deployment logs, so a boot error on the platform is read with `prisma service logs <service>`. The guide says so; tailing is a later change.
- **A value given by a resource that also provides a contract.** A value resource holds its value under a core-only key, so the node itself has no clash. The conflict is the return of `provision()`, which would have to carry both the contract's ports and the value. Allowed only on a resource with no contract until a second case needs both.
- **A report channel for preflight checks that are not about platform variables.** `PreflightInput.report` carries platform-variable findings and a count only. Designing a general channel waits for a second preflight check that needs one.
- **The CI script's deep imports from source paths.** `scripts/e2e-first-deploy.ts` imports from `packages/1-prisma-cloud/0-lowering/lowering/src/`, as four other scripts already do. Changing it is a change to that existing practice.
- **The platform variables with no value are not in the `--report` run report.** The printed deploy report and the JSON output carry the list; the run report file holds steps, timings and the failure cause, and does not. Reason to wait: no CI consumer reads the list from that file yet.
- **Moving Prisma's other repositories off `envSecret()` and `envParam()`.** Both were removed in prisma/composer#431. Internal apps call them: the deploy apps in `prisma/streams`, and the apps in `prisma/asks`, `prisma/program` and `prisma/pdp-control-plane`. `prisma/skills` and `prisma/web` document them. Each moves in its own repository when it upgrades Composer, following the migration guide in the description of prisma/composer#431.
- **The service's own schema can quote a plain platform variable's value at boot.** When the service's schema refuses its input, boot prints the schema library's message, which can quote the value a plain platform variable filled, and with object values one of its keys: ArkType's `cfg["<key>"] must be removed` or `cfg.url must be a URL string (was "<value>")`, Zod's `Unrecognized key: "<key>"`. A platform secret is boxed and never printed. The service-input decision record says errors about a binding's data are the schema library's own messages. Replacing the message for the paths a plain variable filled would reverse that, so it needs its own decision.
- **An author's `pattern` or `uniqueItems` can make boot slow on a hostile or large value.** The validator runs `pattern` and `patternProperties` with the engine's backtracking matcher: with `^(a+)+$` and a 29-character text, one validation took 20 seconds on Node and 0.6 seconds on Bun, and each extra character doubles the time. `uniqueItems` compares every pair of items: a 100 KB array took 1.2 seconds on Bun. The constructor only checks that a pattern compiles. Reason to wait: bounding either needs a matcher without backtracking or a limit on a value's size, which the platform does not record, and the author writes the pattern.
- **Inlined third-party code ships without a notices file.** `@prisma/composer-prisma-cloud` and the shared modules inline `@cfworker/json-schema` (MIT), as they already inline ArkType, `@standard-schema/spec`, `fastq` and `reusify`, without their copyright notices, and the published package carries no notices file. Reason to wait: it is a repository-wide matter, for example a third-party notices file built from the inlined packages' licences.
- **A node constructor's refusal is reported as Composer's own error.** A refusal thrown when the root's body runs, such as a schema `variable()` cannot read or a reserved name, reaches the user with the code `CLI.INTERNAL_ERROR`, which blames the tool for the author's mistake. Reason to wait: it belongs to how the CLI classifies errors thrown during Load, a change of its own.
- **A hand-written recursive schema that nests several combinators on each level can still make `prisma dev` and boot disagree.** The validator recurses on each level of a value, and its stack use per level grows with the combinators the schema puts on that level. With 100 levels, the limit, the recursive schemas ArkType and Zod emit validate on Node and Bun alike, but a recursive definition wrapped in several nested `allOf` runs out of Node's stack, so `prisma dev`, which runs on Node, refuses a text that boot on Bun accepts. Reason to wait: neither library emits such a schema, and a fix needs a validator that does not recurse, or a depth budget counted in the validator's own frames.
- **Running the dev preflight on every rebuild.** Today `prisma dev` works out the values and the unset variables once, at start, so a rebuild that changes which platform variables the services read pauses rebuilds until `prisma dev` is restarted. Running the dev preflight on every rebuild would apply such a change without a restart. Reason to wait: it is a separate change to the dev loop.
- **A root input field the root's body never passes on escapes the one-meaning check.** The graph check's refusal of a plain platform variable node and a root input field with one name, and core's refusal of a platform secret and a root input field with one name, see only the root input fields the root's body passes on to a binding. Composer lists no root schema's fields today. The service-input decision record ([ADR-0042](../docs/design/90-decisions/ADR-0042-service-input-is-one-standard-schema.md)) says Composer never looks inside a library's schema, but Standard JSON Schema offers a public way to read a schema's fields, the one `variable()` uses for its schema, so the fields could be listed through it for a library that implements it. Such a field reaches no service, so no service reads the name two ways. Reason to wait: no app has needed it, and a library that implements only Standard Schema would still not be covered.
- **The local dev server path reads the whole app configuration for a service's variables.** The local target's `materializeEnv` takes the plain platform variable texts for a deployment, and the whole app configuration when a build adapter's dev server is started (`serve`). Both give the same value for a variable the dev preflight accepted. Giving `serve` the start-time texts would make the two the same, but it changes core's `serve` contract. Reason to wait: no behaviour differs today.
- **Where a compute service's port is set.** A compute service declares one per-key param, the reserved `port`, and the deploy reads its number to set the deployment's port mapping before the service exists. Whether the port should be set through a per-key param at all, or somewhere else such as the build options, is not decided. Reason to wait: it is a question about the compute service's design, not about platform variables.
- **Renaming core's `ParamSource` and `paramSource()`.** A per-key param takes no source, so the names now describe a source that no param accepts; it is the plain sibling of a secret source, and a name such as "plain source" would say so. Reason to wait: it is a rename across core's extension interface, `generatedParam()`, `serviceOrigin()` and the glossary.
- **The constructor's reading of a schema ships in service runtimes.** The code that reduces a library's JSON Schema runs only when the root's body runs, but it is built into the `serializer` chunk of `@prisma/composer-prisma-cloud` and into every shared-module entrypoint, because `variable()` shares an entry with the service runtime. Every constructor is packaged this way today. Reason to wait: separating constructors from the runtime entry is a package-layout change of its own.
- **The deploy report's word for a recursive object variable is `json`.** The report reads only a top-level `type` and does not follow `$ref`, while the boot message does. So a recursive ArkType object shows `$platform X (json)` in the report, and its boot error says `does not hold an object`. Chosen on purpose. Reason to wait: it is a choice about the report's wording, to revisit when the report is next discussed.
- **Core keeps its own copy of `isPlainObject`.** `packages/0-framework/1-core/core/src/value.ts` has the same function `@internal/input-document` exports. Reason to wait: core cannot import from a Prisma Cloud package, so one copy needs a home in foundation, a small change of its own.

# ORM 8.0.0-rc.25 upgrade — deferred (2026-11-23)

- **Deploying a named ref that declares `policies`.** A ref file can carry `policies` since 8.0.0-rc.25. A deploy to such a ref now fails with `TARGET_REF_POLICIES_UNSUPPORTED` before it touches the database. What remains is to pass the ref with its policies to the ORM's `migrate`, so the ORM checks them and refuses a mismatch with `MIGRATION.POLICY_MISMATCH`, and to let the person deploying consent to a policy change through `permitPolicyChange`. Reason to wait: the policies must ride in the `OrmMigration` resource's stored props so a change to them triggers a migration, and consent needs a design.
- **`examples/orm-demo`'s migration snapshot no longer loads.** Planning from it fails with `CONTRACT.VALIDATION_FAILED`, because the snapshot has an older shape of a default's reference. Reason to wait: it matters only when the next migration for that example is planned, and the upgrade guide says to leave snapshots alone.

# ORM 8.0.0-rc.26 upgrade — deferred (2026-12-02)

- **Make `@prisma/orm-toolchain` a peer of `@prisma/composer-prisma-cloud`.** The ORM's decision record 329 has every package that an application installs name the ORM packages as peers; Composer keeps the toolchain a regular dependency (ADR-0046) and loads the application's config through it. While every ORM pin is one exact version, the facade's own peer on the toolchain forces the application's copy to the same version, so the package manager installs one copy and nothing differs. A peer would make that structural rather than a consequence of the pins. The same record also says Composer loads a second copy of the ORM on purpose, which Composer does not; that sentence should be corrected with the ORM. Reason to wait: it amends ADR-0046, a design change that should not ride the release that moves to ORM 8.0.0-rc.26.
- **A CI check that a standalone install gets one copy of each `@prisma/orm-*` package.** `scripts/check-npm-effect-resolution.mjs` checks this for `effect`; the same check for the ORM packages would catch a manifest that drifts from the facade's peers. Reason to wait: it is a new CI check of its own, not part of moving to the new ORM.

# ORM 8.0.0-rc.27 move (Composer 0.41.1) — deferred at review (2026-12-03)

- **The contracts-emitted CI check does not cover snapshots.** `scripts/emit-contracts.mjs --check` compares only each project's `contract.json` and `contract.d.ts`. A snapshot under `migrations/snapshots/` that `prisma contract emit` would rewrite, which is the defect ORM rc.27 fixed, passes CI. Include the snapshot files the emit changes in the check. Origin: drive code review of the rc.27 move. This would not catch a snapshot whose `contract.d.ts` alone is stale: the ORM does not rewrite a snapshot whose `contract.json` matches, so `scripts/lint-contract-snapshots.mjs` stays needed for that. Raise with the ORM team whether `contract emit` should refresh that file too.
- **The examples' `migration.json` and ref files have no `formatVersion`.** Prisma ORM 8.0.0 will refuse such files. Already true before the rc.27 move; run the ORM's `stored-files-format-version` script on the examples before Composer moves to 8.0.0. Origin: drive code review of the rc.27 move.

# Skills sync at the workspace root — deferred at review (2026-12-03, PR #484)

- **Auth module README, Composer 0.34.0 upgrade note:** it runs `prisma skills sync` "from the app's root" and then `node .agents/skills/prisma-8/...`. With `prisma` 8.0.0-rc.38 or later in a monorepo, the sync writes the copy at the workspace root, so that path does not exist from the app's folder. Say "from the workspace root". Found in the review of prisma/composer#484.

# prisma host 8.0.0-rc.39 move — deferred at review (2026-12-04)

- **Nothing in this repository's CI runs the host's deploy path for a folder with no Composer config.** Since `prisma` 8.0.0-rc.39 that path uses Composer's authoring and control API: `defineConfig` from `@prisma/composer/config`, `node()` and `compute()` in a generated `service.ts`, `@prisma/composer/node/control`, `@prisma/composer-prisma-cloud/control` and `composerSection.validate` from `@prisma/composer-cli/family`. The root overrides make the host load the workspace's copies, and `check:cli-engine-pin` proves where they resolve, but a breaking change to those surfaces passes CI here and breaks the next host release. Origin: drive code review of the rc.39 move. Reason to wait: running the host's deploy path needs a design of its own (a fixture project, and whether it deploys or stops before the network), and the host's code lives in the prisma CLI repository.

# Composer's own copy of the Prisma Cloud resources — deferred at review (2026-12-15)

- **The CLI holds wording that belongs to the Prisma Cloud target.** `ALCHEMY_ADOPT_ADVICE` in `packages/0-framework/3-tooling/cli/src/deployment-summary.ts` rewrites advice in Alchemy's error messages that does not apply to a Composer user. Its last two patterns match messages that only the Prisma Cloud resources produce, so the framework knows about one target, which it should not. There are two ways out. Core could let an extension supply rewrites for its own providers' messages, which adds to a core interface and needs a design first. Or we could reword the messages in our copy, which makes it differ more from Alchemy's. Until then, keep the subpath `@internal/cli/composer-advice` and `adoption-advice.test.ts` in the `prisma-provider` package, which fails when a message is not rewritten. Origin: drive code review.
- **Under pnpm, every Composer upgrade replaces every compute deployment, even when nothing the service runs has changed.** The node and nextjs build adapters (`src/control/build.ts` in `packages/0-framework/2-authoring/node` and `nextjs`) bundle the service module into `main.mjs` with esbuild. Esbuild writes the path of each bundled file in a comment, and under pnpm that path contains the package version (`node_modules/.pnpm/@prisma+composer@<version>/…`). So a new version changes `main.mjs`, which changes the artifact's hash, and Alchemy replaces the deployment. We confirmed this on 2026-12-15 with two pnpm-style installs of the same code under different versions. The paths are relative to the directory the deploy runs from, so running it from elsewhere probably has the same effect; we did not check. A likely fix is to leave those comments out. That changes every artifact once, so it needs a release note. This is older than the project. Origin: second review round.

# alchemy 2.0.0-beta.88 upgrade — deferred at review (2026-12-15)

- **Since arktype 2.2.9, and in arktype 3, a narrowed arktype schema on a platform variable is accepted and its check silently dropped.** Composer reads the schema given to `variable({ name, schema })` through the Standard JSON Schema converter (`~standard.jsonSchema.input` and `.output`, in `packages/1-prisma-cloud/1-extensions/target/src/variable-json-schema.ts`). Up to arktype 2.2.7 that converter refused a predicate, so `type('number').narrow((n) => n > 0)` was refused with a clear error. From 2.2.9 it returns `{ type: "number" }` and drops the predicate, so the variable is declared without the check and nothing tells the author. arktype's own `toJsonSchema()` still refuses it. Users already get such a release through their own range, and every user of ArkType 3 has it. The test that would catch it ("the library cannot write the schema as JSON Schema" in `typed-variable.test.ts`) passes only because the repository's lockfile keeps arktype at 2.2.7; the dedupe in the upgrade moved it to 2.2.10 and the test failed. A fix needs either a way to detect what the converter dropped, or a second check through arktype's own `toJsonSchema()` for arktype schemas; which one is not decided. Origin: CI on the upgrade's pull request.

# Public URLs P2, pending hostnames — deferred at review (2026-12-15)

- **The framework has no general way for an extension to tell the user what to do after a deploy.** A pending public URL needs the user to publish DNS records and press Check once, which the deploy can only tell them after apply. Core carries the records in the entity's `details`, but nothing in the framework says an entity needs action, so the framework's `deploy` command cannot print it. As a stand-in, the published `@prisma/composer-cli` wraps the `deploy` operation it hands the framework family (`withPendingPublicUrls` in `packages/9-public/composer-cli/src/family/pending-public-urls.ts`) and prints a warning per pending public URL. Every target with a setup step that finishes after the deploy (certificates, DNS, OAuth consent) will need the same. Revisit with a decision record for a target-agnostic "action required" on the deploy report. Found by the system-design review of P2.
- **The RoutingUrl takeover check misses an App replaced in the same deploy.** The check (`packages/1-prisma-cloud/1-extensions/target/src/routing-url-takeover.ts`) compares a custom domain's service with the target's App row in state. If the first deploy after the move also replaces that App (a changed project or region), state still holds the old App id, so the check passes. The RoutingUrl then finds no backfilled row on the new service, and its create fails with `RoutingUrlHostnameTaken` after the App was replaced. The custom domain is not deleted, so the hostname keeps serving; the failure is confusing, not an outage. Found by the code review of P2.

# Next.js first deploys — deferred at design (2026-12-23)

- **`prisma deploy` reports success for an app that crashes or answers every page with an error.** The deploy waits for the platform status `running`, then moves the live URL to the new version (`packages/1-prisma-cloud/0-lowering/prisma-provider/src/Deployment.ts`), and never asks the app for a page. The version that worked before stops serving. Three of four simulated Next.js deploys printed "Deployed" over a broken site on 2026-12-23, one of them three times in a row. Composer probed the live URL until August 2026, when "leave readiness to the platform" (e4ebf63f) removed it; the platform has no such check (pdp-control-plane, ADR-020). The question is bigger than a probe and needs its own research and design: what "deployed" promises, which failures it must catch (a home page can work while another page kills the process), what happens to the previous version and to services that depend on each other, and whether the platform, Composer or the CLI checks. Nothing about the behaviour is agreed.
- **In a root written as code, nothing reports a URL variable that clashes with another declaration of the same name.** Two `urlVariable()` nodes for one variable name in different modules, such as `shop.a.webUrl` and `shop.b.webUrl`, both load, and the last one wins silently (`templateVariableValues` in `packages/1-prisma-cloud/1-extensions/target/src/descriptors/template-variable-values.ts`). A `urlVariable()` with the name of a `variable()` loads too, and Composer's value silently hides the one set on the platform. `config()` refuses both for its own entries. `urlVariable()` is public since this project, though it is meant for tools and the CLI writes one node, so nobody is hit today. The check belongs in the target's graph check (`src/graph-check.ts`), for every template variable. Origin: drive code review.

# Two versions of a schema library in one app — deferred at design (2026-12-24, TML-4492)

- **Make `@prisma/composer` a peer of `@prisma/composer-prisma-cloud`.** ADR-0016 asks a module from another publisher to do so, and the ORM packages would follow the same rule (see "Make `@prisma/orm-toolchain` a peer" above). It would keep two versions of Composer out at install with npm; ADR-0076's type check does that job now. Not done, because in a workspace with ArkType 2 and 3 pnpm would then install two copies of the Prisma Cloud package where it installs one today, and Load refuses a contract from a second copy.
- **A contract from a second copy of the package that defines it is refused at Load**, although the types fit: `email()` in the root and `emailSender()` in a service, when the two workspace packages have different copies of `@prisma/composer-prisma-cloud`. The error, "do not satisfy the slot's required contract", does not name the cause. Either RPC contracts of our own modules compare by something both copies share, or the error names the two copies.
- **Before GA: two versions of Composer fail the type check.** That fits the exact versions ADR-0072 asks for and not the ranges an application may use from GA.
- **When #568 and #569 merge, check the version that "Building an app" names.** "Service input" says that ArkType 3 is supported, and that `secretString()` alone refuses a plain string, from Composer 0.49.0. That assumes that the release before them is 0.48.0.
- **After the release that supports ArkType 3, drop the `@2` from `pnpm add arktype@2`** in the README and the guides. The commands keep it until then because the docs site publishes at every merge, and the released Composer doesn't support 3 yet. `getting-started-guide.test.ts` in `test/integration` refuses a command without a version, so it changes too.
