# Architectural Principles

Structural rules that shape Prisma Composer's architecture and package boundaries.

## No globals — all dependencies are injected

Application code never reads global configuration or looks up a service by name —
no `process.env`, no discovery, no magic. Every resource a Module uses is handed to
it as a typed dependency. Configuration still reaches a compute unit as environment
variables, but that channel **terminates at the framework's host shim**, which
hydrates it and injects typed clients; user code — including framework-hosted
code, which reaches its dependencies through a `use(…)` accessor — never touches
the environment. The framework propagates data to user code only through
dependency injection. See
[the authoring surface](../03-domain-model/authoring-surface.md).

A template Service, written with `service({ install, build, start })` in `simpleConfig()`, is the exception: it is the user's own unmodified app code, configured through environment variables such as `API_URL`. The principle applies once the user moves it to code, where typed clients replace the variables. See [ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md).

## Wiring precedes execution — Load, then Hydrate

A Service or Module is *wired* and then *run*; it never runs itself. Executing its
`define` Loads an in-memory graph that the framework validates for integrity
before anything executes; only then is the graph Hydrated — adapters attached,
data pushed through. This holds symmetrically for Services and Modules, so an
integrity error
surfaces at Load, a test can trust nothing ran until the graph was whole, and the
topology can be inspected without a deploy. See
[the authoring surface](../03-domain-model/authoring-surface.md).

## Runtime-agnostic — no Node or Bun coupling

The framework's shipped surface — core and target packs — never depends on a specific
JavaScript runtime: no Bun APIs, no Node-only modules, not even type-only imports of
a runtime's types in public signatures. Anything runtime-specific — a database
driver, a server API — enters from application code, which owns its runtime choice,
or through an adapter the app supplies. A deployment platform may fix a runtime
(Prisma Compute runs Bun); that is a hosting fact about the target, not a dependency
of the framework.

## We don't bundle the app's code — and we don't guess

The framework **never** bundles or transforms your application's code — your
build (`next build`, `tsdown`, …) produces the runnable. Downstream, the
framework assembles the deploy artifact, but only by **documented, deterministic**
steps: it validates the built output, adds its boot wrapper, and performs the
app-type's documented deploy step (a Next app gets its `.next/static`+`public/`
copied in exactly as the Next docs prescribe). What it must **never** do is
*guess* or *launder*: no filename guessing (the wrapper's name is dictated), no
monorepo-depth inference (the app's location in a standalone tree is *found* by
locating `server.js`, not computed), no baking absolute paths into artifacts, and
a symlink is **never** dereferenced. A symlink survives packaging as a symlink
only after assembly resolves its real target and proves that target stays inside
the bundle; a link that escapes the bundle or dangles is a hard error naming the
link. Runtime files enter the bundle only by tracing the entry the author
declared — never by discovering one. When the author writes a template Service's build and start commands in `simpleConfig()`, the deploy runs those commands word for word and never works out a build or a start of its own; when the author leaves `install` out, the Compute SDK installs by its documented rule (the package manager named by `packageManager`, else the one whose lockfile is present, else npm). See
[ADR-0005](../90-decisions/ADR-0005-users-build-the-framework-assembles.md) and
[ADR-0047](../90-decisions/ADR-0047-compute-assembly-preserves-safe-runtime-topology.md);
every guessing/laundering violation has produced a real deploy failure. Do not
relitigate.

## Code over configuration

Your topology is *inferred* from your application code — type-checked, and living in
your TypeScript, not a separate manifest you maintain by hand. The structure you
write is the structure that deploys; the two can't silently drift. The node
constructor's declaration (`compute(…)`, `module(…)`) *is* the manifest: one live value
read by the control plane at deploy and by the runtime host at boot, so there is
nothing to keep in sync.

## Tree-shakeable by default

Control-plane code (inferring, emitting, provisioning) and execution-plane code
(running your app) live behind separate imports, so build-time machinery never
lands in your application bundle. You ship only what runs.

## A node's address is its identity, everywhere

A node's address (`shop.auth.api`, the path of provision IDs starting at the root, whose address is the deployed app name) is its one identity, and the only form used to refer to the node. A provision ID is the node's name unless `provision()` sets one, so the names an author writes are, by default, identity. Everything that needs to say "this node" is derived from the address: config keys, the boot address and the deploy engine's resource IDs inside the deploy, and, verbatim, the node's identity in whatever topology and platform rows a target records. The CLI, errors, logs and `serviceOrigin()` use the same full address. Every name a target writes on the platform is the address too, since a node has one form of name; such names are labels, and they and the IDs a platform generates are never identity. Changing an address makes a different entity; changing a label changes nothing. A node that names something Composer does not own, such as a platform variable node, records no platform row and no topology node, and the thing it names keeps its owner's handle, such as the variable's name. See [ADR-0057](../90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) for how Prisma Cloud records it.

## The framework has no knowledge of specific deployment targets

The core deals only in the abstract model — Modules, inputs, outputs, resources — and
never branches on where you're deploying. Everything a given target needs (Prisma
Cloud's resource types, or another's) arrives as an extension pack.

## A layer does not know what is built on it

The packages are layered: foundation, core, the authoring surfaces, tooling,
then each deployment target with its lowering, its extensions and its shared
modules
([ADR-0028](../90-decisions/ADR-0028-numbered-domains-and-layers-enforced-by-dependency-cruiser.md)).
Each layer owns its own concepts. Core owns Modules, Services, Resources and
Connections. Service RPC is one kind of Connection, owned by the authoring
layer. Prisma Cloud is one deployment target. Cron and streams are Modules
built on that target.

A layer may use the layers below it. It contains nothing that exists for a
concept a layer above it owns: no import, and no type, method or field either.
This is what lets someone add a kind of Connection, a deployment target or a
Module without changing a lower layer.

```ts
// Core's service interface. Every service on every target has these.
interface RunnableServiceNode {
  run(address: string, boot: () => Promise<unknown>): Promise<unknown>;
  load(): HydratedDeps;
  input(): InputValue;
  // acceptedRpcKeys(): string[]  ← does not belong: only service RPC has these
}
```

A member belongs in a layer when that layer's own model needs it, which means
every implementer has a real answer for it. A member that only one layer above
would call belongs to that layer's concept, and a more general name
(`acceptedKeys()`, `reservedValue(name)`) does not change that.

When code in a higher layer cannot reach a value it needs, the change is made
in the layer that owns the concept. Often that layer can ask for the value
through something the lower layer offers to everyone: a dependency, or a field
of the Service's input. If nothing carries it, that is a gap in the design to
settle, not a reason to widen the lower layer.

[The framework has no knowledge of specific deployment targets](#the-framework-has-no-knowledge-of-specific-deployment-targets)
and [Compose, don't special-case](guiding-principles.md#compose-dont-special-case)
are this principle for two particular cases.

## Data contracts are the interface for data resources

A data contract names exactly what a Module may read and write; a resource plugs in
only if it satisfies that contract. It's the data-world version of an Alchemy
Layer: the consumer depends on a typed interface (`Context.Service`), and any
implementation that satisfies it can be swapped in.

## Realtime/streaming-first

Streaming and subscription are first-class in the runtime from day one, not bolted
onto a request/response model after the fact. We build for the hard case — async,
durable, ordered delivery — so the synchronous case falls out for free, not the
reverse.
