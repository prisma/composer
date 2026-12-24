# Glossary (ubiquitous language)

The shared terms used across the framework's design docs. This is the **authoring
plane** vocabulary — what a developer writes and thinks in. For how these lower
to the provisioning and hosting planes, see `layering.md`.

The **compile target** — the Alchemy/Effect terms these authoring nouns lower
*down to* — is catalogued in "[Provisioning plane — the compile
target](#provisioning-plane--the-compile-target-alchemy--effect)" below. That
section is the substrate the next layer of abstraction is built on; the broader
Alchemy research write-up lives in `../04-inspirations/Alchemy/glossary.md`.

## Core nouns

A node either has a **managed lifecycle**, or names a value the platform holds and the operator sets. A node with a managed lifecycle can be recreated in a fresh environment and stood up in the local emulator. **Services** (your code) carry that lifecycle, and so do **Resources** (managed dependencies), except a [value resource](#value-resource); **Modules** group them into bounded contexts. A value resource, such as a [platform variable node](#platform-variable-node), is the second kind: Composer lists the value it names and checks that it has one, and never creates it. Anything else without a lifecycle, such as an external URL, is part of a node's **[Input](#input)**, not a node.

### Module

The unit of composition: a **bounded context** that wraps some Services,
Resources, and other Modules, **depends on** interfaces and **exposes** interfaces, and is
connected to other Modules only through them. A Module runs **no code of its own** — its behaviour is
the composition of what it wraps.

A Module **behaves like a Service**: stateless, reprovisionable, and equivalent to its
past incarnations, with typed dependencies and exposed interfaces. That shared behaviour is what
makes nesting work — a nested Module is wired exactly as a Service is. It stays a
distinct type, with composition behaviours a Service doesn't have.

- A Module is an *authoring/reasoning* unit. It is not a single deployed object — it
  lowers to a subgraph of hosting primitives (see `layering.md`).
- **Nesting.** A wrapped node's dependencies and exposed interfaces connect either to the
  parent Module's own or to a sibling (Service, Resource, or Module) inside the same Module; a
  wrapped node reaches outside the Module only through the parent's boundary.
- **Input.** A Module declares its [Input](#input) as one `input` Standard Schema, as a Service does, and whoever provisions it binds it. Its body receives `input`, a dictionary with one [value](#value) per input field, and can only pass a field on, by name: into a `provision()` binding or, for a [plain field](#field), as a `resolve()` dependency. The dictionary itself is not a value: passing it on whole fails to compile, and Load refuses it.
- **Composite, not atomic.** Where a Service is a leaf (opaque), a Module is
  transparent: the framework sees its dependencies and exposed interfaces *and* the internal topology it owns. The
  Module decides how the Services, Resources, and Modules it wraps connect; its
  knowledge ends at its boundary.
- **The App is the outermost Module.** The whole application is itself a Module — the outermost one, and what you deploy — owning the top-level topology: the Module-to-Module wiring and any shared Resources. A shared database, for instance, is owned by the outermost Module, which wires it to each consumer's data dependency (and owns its migration — see Aggregate Contract). It is written with `appRoot()`, which builds an [app root](#app-root): a module node in every other respect, but one that nothing can provision, so it is never nested, and the only module that can provision a [value resource](#value-resource), such as a platform variable node. A root written with `module()` is still accepted, but it cannot provision a value resource.

### App root

The **root** is a position: the outermost module, the one the entry default-exports, or the `deploy` section of `prisma.config.ts` holds as `app`, and nothing provisions. The **root module** and the **root node** are other names for that position. A node built with `module()` can hold it: an entry that default-exports one is still accepted as the root. The section's `app` accepts only an app root.

The **app root** is a type: `AppRootNode`, built with `appRoot()`. It is the only node this repository's guidance puts in the root position. It takes what `module()` takes minus `deps` and `expose`, because nothing provisions it, so nothing can wire into it or consume from it. Its body receives `input`, `environment` and `provision`. Its `provision()` is the only one that accepts a [value resource](#value-resource): in a `module()` body, provisioning one fails to compile with an error that names `appRoot()`. `provision()` refuses an app root, at compile time and at Load, so it is never nested. In code: `appRoot()`, `AppRootNode`, `AppRootContext`, and `isRoot()` on every module node, which answers `true` only for an app root, even when a `module()` node holds the root position.

### Service

A **provisioned compute unit that runs your code** — an HTTP API, a web app, a
worker. It **depends on** typed interfaces and **exposes** typed interfaces — the same
boundary a Module has — but it is **atomic**: the framework sees that boundary and nothing
inside. Lowers to a
compute unit on the chosen deployment target — Prisma Compute on Prisma Cloud, or
another target's equivalent (Alchemy calls it a Platform).

### Template Service

A Service written as commands in `prisma.config.ts`: `service({ install, build, start })` inside `config()`, from `@prisma/composer-prisma-cloud/control`. It contrasts with a configuration that names an entry or an `appRoot()`, with Services written in code as `compute()` nodes. `service()` returns the template entry, not a Service node; `config()` turns each entry into a `compute()` node with a `commands` build and the same address the Service would have in code: its provision id is the entry's key, or the entry's `id` when it sets one. The key always names its URL variable. A template Service is the user's own unmodified app: the deploy builds it from its commands, and it reads its peers' URLs from `<ENTRY>_URL` environment variables, the details of the template's `prismaPostgres()` and `bucket()` entries from template variables named after those entries' keys, and every variable the template declares with `variable()` or `variable.secret()`. A `prismaPostgres({ migrate })` entry's command migrates its database on every deploy ([ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md)). Moving it to code means writing the root with `appRoot()` under the same ids. A tool can also write a template app out as files, with a `compute()` node for the Service; the Service is still the user's unmodified app and reads the same variables when the root provisions `urlVariable()`. In code: `ServiceTemplate`, `ResourceTemplate`, `config()`, `COMMANDS_BUILD_TYPE`, and the `url-variable` and `resource-variables` node kinds.


### Template variable

A variable that Composer sets for the Services of a template app (`config()`) to read: a Service's `<KEY>_URL`, a database's `<KEY>_URL` and `<KEY>_URL_POOLED`, and a bucket's `<KEY>_ENDPOINT`, `<KEY>_BUCKET`, `<KEY>_ACCESS_KEY_ID` and `<KEY>_SECRET_ACCESS_KEY`, named after the entry's key. A `url-variable` or `resource-variables` node declares them. `config()` provisions these nodes; a tool that writes a template app out as files provisions the `url-variable` node with `urlVariable()`. Every template Service receives all of them, each as a [service variable](#service-variable). A declared variable (`variable()`) is not one: its value is set on the platform. See [ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md). In code: `TemplateVariable`, `templateVariables()`, `writesTemplateVariables()`.

### Resource

A **node that is not the app's own code**: either something a provider manages for the app, which the framework can create, update and delete, or a [value resource](#value-resource), which names a value the platform holds and which the framework lists and never creates, such as a platform variable node. Most managed Resources hold **state**, such as a database, a bucket or a cache. Surfaced as a typed **capability** (via an Alchemy Layer): the Resource exposes it as an interface, a Module depends on one, and the wire is valid iff the exposed interface satisfies the dependency. A Resource may expose nothing: a public URL offers a hostname to the internet, which is outside the graph, so no node can depend on it.

The lifecycle can be implemented by cloud APIs *or* third-party/partner APIs, so a
provisioned third-party account is a Resource too — a Stripe product, a Tigris
bucket, a Prisma-brokered Mailchimp account. The test is whether something manages
its lifecycle, not whether it's first-party.

- **First-class**: Prisma **Postgres** (data, via Prisma ORM contracts) —
  the framework-native treatment.
- **BYO**: any Alchemy resource (object storage, cache, queue, provisioned
  third-party) exposed through a capability Layer. The Module depends on the
  capability, not the vendor — swap R2 for S3 by swapping the Layer.

A Resource may also declare dependency slots, wired when it is constructed, so
it can depend on the Service it serves: a public URL is one, a Resource by kind
and a driver by role ([ADR-0060](../90-decisions/ADR-0060-public-traffic-reaches-a-service-through-a-public-url.md),
amended 2026-10-29). A Resource node that is wired carries references from the
module body that built it, so it can only be provisioned there. A Resource's
configuration that may hold a Value goes in `props`; Load resolves Values there
and nowhere else on a Resource.

Not Resources: **Compute** is what a Service lowers to (one per deployment target
— Prisma Compute on Prisma Cloud); a **Stream** is a connection style; a service
you call but don't provision is part of the caller's **Input**, not a Resource.

See `layering.md` → Resources: first-class vs BYO.

### Driver

A node that depends on what it sends work to and that nothing calls. Cron and a
public URL are drivers ([ADR-0020](../90-decisions/ADR-0020-scheduled-work-is-a-driver-not-a-resource.md)).
Elsewhere in these docs, "driver" also means a database client library.

### Slot

An instant at which a scheduled job is due, computed from the schedule and the clock alone. There is one run per job and slot, and the trigger carries the slot as `scheduledAt` ([ADR-0020](../90-decisions/ADR-0020-scheduled-work-is-a-driver-not-a-resource.md)). The guides call it the time a run is due.

### Input

What a Service or a Module needs, per environment, from whoever provisions
it, other than its dependencies: values that are **not themselves nodes**.
The node declares its input as one Standard Schema, `input`
([ADR-0042](../90-decisions/ADR-0042-service-input-is-one-standard-schema.md),
[ADR-0061](../90-decisions/ADR-0061-a-module-declares-its-input-as-a-compute-service-does.md)),
and whoever provisions it binds that input with
`provision(node, { input: { … } })`, an object that mirrors the schema. The
framework checks the binding with the schema and injects the result; user
code never reads the environment (no-globals). Each key of a binding takes:

- a **literal**: the author writes the data, and it travels in the
  service's input document;
- a [value](#value): `environment.name`, a `resolve()` result, or a field of
  the provisioning module's own input;
- a **source**: target-provided logic that turns what the author supplies
  into data. A source is a value too. Prisma Cloud's:
  - **a [platform variable node](#platform-variable-node)'s value** — the app root provisions `variable({ name })` or `variable.secret({ name })` and passes the value down. The service reads the variable at boot. Its value **never enters deploy state**. A [platform secret](#platform-secret)'s value is also **redacted**.
  - **`generatedParam(...)`** — the author supplies generation parameters;
    the **target generates the value at deploy** and **persists it in deploy
    state**, stable across redeploys. A generated value can act as
    asymmetric knowledge (an rpc service key, an instance signing key) but
    it is **not a secret** — it is config the system produces and owns.
  - **`serviceOrigin(address)`** — the public origin of another service in
    the environment being deployed, which exists only once the deploy has
    created that service.

A value the operator supplies and the deploy reads is a [root input field](#root-input-field), which the root passes down like any other value.

A binding is typed from the schema's input type, for a Service as for a Module. In a binding, a field typed `secretString()` takes only a secret: a platform secret's value or a redacted `generatedParam()`, or a module's own secret field passed on. A secret box written in a binding fails to compile, because a secret's value never sits in the code, and no pointer is ever written as a literal. A [wrapped field](#field) also takes a plain runtime value: a plain platform variable's value, `serviceOrigin()` or a plain `generatedParam()`. A plain field takes neither, and a binding that gives it one fails to compile. Where the compiler sees no type, such as a schema without type information or a cast, the deploy checks each value known only at boot as its pointer, so a plain field bound to one fails the deploy.

A service also has per-key `params`, each bound to a literal or a deploy-time value, never a source. A compute service declares one, the reserved `port` ([ADR-0032](../90-decisions/ADR-0032-params-bind-at-provision-to-a-literal-or-a-deploy-time-value.md)).

Two properties fall out of the source, and neither is its own category:

- **Persistence follows the source.** A platform variable's value never enters deploy state: the service reads it at boot, from its input document's marker. A root input field is read again on every deploy. Generated and literal values live in the deployment. Persistence is a *consequence* of where the value comes from, not a flag.
- **Redaction is an orthogonal facet** — whether a value is printed in the deploy report and logs, or masked. A platform secret is always redacted; a generated param may be redacted (a signing key) or plain (a generated id). Redaction is about *display*; it does not make a value a secret. A value is a secret when it is held outside Composer and the deploy never holds it: today that is a [platform secret](#platform-secret), which is *externally sourced and never in state*.

**The framework never produces a secret.** It names platform variables (carrying only the name), and it generates config params (which it may store). The secrets in the system are the platform secrets the app root declares. Much of what the framework writes is neither — it is **graph-materialized** config (a connection or resource address computed from the topology); a wire's change is a graph event, detected by provenance, never by inspecting the value.

To pull an unmanaged external dependency *into* the topology as a reproducible node,
provision it (making it a Resource) or wrap it in a Service that exposes your domain
interface.

### Value

An opaque stand-in, in a module body, for data that is known later: by the
end of Load for a deploy-time value, or only on the platform for a
[runtime value](#runtimevalue). The body can pass a value wherever data of
its type is accepted. It cannot read the data: turning a value into text or
a number, serializing it or listing its keys fails the deploy. It can branch
on a value with a truthiness check or `typeof`, but a value is always an
object, so the branch always goes the same way, in every environment, and
cannot vary the graph. That is what keeps the graph's structure the same
whatever inputs Composer is given
([ADR-0062](../90-decisions/ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)).
The data a value stands for is its **real value**.

- **Provided or computed.** A provided value is handed to the module body: `environment.name` is one, a deploy-time fact of the environment, and each field of a module's `input` is another, whose real value is read from the module's input after its schema has validated it. The `input` itself is a dictionary of these values, not a value, so no binding accepts it. A root's input is the [app configuration](#the-app-configuration). A computed value is what `resolve(dependencies, fn)` returns; Load runs `fn` with its dependencies' real values after every module body has run, with `provision` disabled. `resolve()` declares a computed value; Load resolves every value.
- **Deploy-time or runtime.** A deploy-time value has its real value by the end of Load: `environment.name`, a `resolve()` result, a [root input field](#root-input-field), and a module input field bound to one of these. A platform variable node's value, `generatedParam()` and `serviceOrigin()` give [runtime values](#runtimevalue): the platform holds the data, or the deploy creates it later, so Load holds a pointer in its place. A `resolve()` lists deploy-time values only: listing a runtime value fails to compile, and Load refuses a dependency whose real value is a pointer or holds one.
- **Sources are values.** `generatedParam()`, `serviceOrigin()` and the `provision()` of a platform variable node each return one object that is a value and the deploy target's source. Where a service's binding takes a source, the target receives that object.

In code the type is `Value<T>`, and `RealValuesOf<D>` is the tuple of real-value types `fn` receives for a dependency tuple `D`. A source's type is the source and a value at once, such as `SecretSource & RuntimeValue<SecretString>` for a platform secret's value. A value is not a node: it has no lifecycle and no address. Elsewhere in this glossary "value" in lower case keeps its ordinary meaning, plain data such as a param's value.

### RuntimeValue

A [value](#value) whose data exists only on the platform the app is deployed to: the service reads it at boot. A platform variable node's value, `generatedParam()` and `serviceOrigin()` give one. In code a runtime value is `RuntimeValue<T>`, which is `Value<Pointer<T>>`. `T` is the data the service receives: `string` for `serviceOrigin()`, and for a plain platform variable the type its `schema` gives, such as `RuntimeValue<number>` for `variable({ name: 'SMTP_PORT', schema: type('number') })`.

At deploy its real value is a **pointer**: an object that names the [variable on the platform](#a-variable-on-the-platform) holding the data. For a platform variable node's value that is the platform variable; for `generatedParam()` and `serviceOrigin()` it is one of Composer's own `COMPOSER_` variables. The deploy writes the pointer into the service's input document, and the service reads the variable at boot. A pointer has one of two kinds, which it records in its data:

- a **secret pointer**, typed `Pointer<SecretString>`, from a platform secret's value and a redacted `generatedParam()`;
- a **plain pointer**, typed `Pointer<T>` for the data type `T` its source gives, from a plain platform variable's value, `serviceOrigin()` and a plain `generatedParam()`.

A pointer is typed by its source. `serviceOrigin()` and a plain `generatedParam()` give a `Pointer<string>`. A plain platform variable's value gives a `Pointer<T>`, where `T` is its schema's output type, or `string` when it has no schema. `isSecretPointer(x)` from `@prisma/composer` narrows to `Pointer<SecretString>`, and `isPlainPointer(x)` to `PlainPointer`, a plain pointer of any data type. A schema may return a copy of a pointer: ArkType copies its input when a transform runs in it or when it deletes undeclared keys. The copy keeps the pointer's kind and the variable it names, and Composer treats it as the same pointer. A pointer throws when code turns it into text or a number. A `resolve()` cannot list a runtime value, so its function never receives a pointer.

### `field()`

`field(inner)`, from `@prisma/composer/arktype` or `@prisma/composer/zod`, wraps the schema of one field of an input schema. A **wrapped field** accepts what `inner` accepts and a plain pointer, so it also takes a runtime value with a plain pointer. Its input type is `In | Pointer<In>` and its output type `Out | Pointer<In>`, where `In` and `Out` are `inner`'s. A wrapped field holds the whole value one source supplies: text, a number, a boolean, or an object or array when a platform variable's schema says so, so `inner` may be an object schema. A **plain field** is written without `field()`: the author's request for deploy-time data, and the kind of field a `resolve()` computes with, since a wrapped field's real value may be a pointer. A secret field is `secretString()`, which accepts a secret box or a secret pointer and needs no `field()`. For another Standard Schema library, `@prisma/composer` exports `Pointer`, `PlainPointer`, `isPlainPointer()` and `isSecretPointer()`, with which an author writes the same two helpers. A service reads a wrapped field as `Out`: `service.input()` returns the schema's output with every pointer removed, because at boot each pointer has been replaced by the value of the variable it names.

### Platform variable

A variable on the platform that a service reads by name at boot. The app declares each one with a [platform variable node](#platform-variable-node) in its root, so every message can name the node. The service reads it through a field of its `input`. "Plain platform variable" means the non-secret kind; the secret kind is a [platform secret](#platform-secret). A deploy does not copy its value from the developer's local environment and does not read it: the platform hands it to the running service. For now the operator sets it on the platform, with the `prisma` CLI or in the Prisma Console. Under `prisma dev`, the local target plays the platform's part: it reads a plain platform variable's value from the app configuration and a platform secret's from the app secrets, and hands it to the local service. The operator sets it in the [variable group](#variable-group) the environment's branch receives. An existing branch override, the older way to give one branch its own value, is used before the group's value ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)). The variables Composer sets itself are [variables on the platform](#a-variable-on-the-platform) but not platform variables, because the app does not declare them. The deploy's list of platform variables with no value also names variables the app does not declare: those set in a `.env` file that assembly left out of a service's bundle ([ADR-0074](../90-decisions/ADR-0074-assembly-leaves-env-files-out-of-the-bundle.md)). In code: `PlatformVariableReader`, `UnsetPlatformVariable`, `PlatformVariableCheck`, `LeftOutVariable`.

### Platform variable node

The node that declares a [platform variable](#platform-variable), built with `variable({ name })` or `variable.secret({ name })` from `@prisma/composer-prisma-cloud` and provisioned in the [app root](#app-root). `variable({ name, schema })` also says what the variable's text holds: `schema` is a schema from a library that implements Standard JSON Schema, such as ArkType or Zod, and the node keeps the plain JSON Schema it emits, reduced to the keywords that validate, in its `props`. A schema that accepts only text gives the text; any other schema reads the text as JSON. Without `schema`, the value is the text. `variable.secret()` takes no schema. `provision()` returns the variable's value, with `id` on it, and the root passes that value down through module inputs to the services that read it. The value goes into a field of a service's or a module's `input` only, never a per-key param. It is a [value resource](#value-resource) of type `platform-variable`: it creates nothing, writes no row, and is not sent to the application topology. Its default provision id is the variable's name in camel case (`EMAIL_FROM` gives `emailFrom`). The loaded graph lists every node and, in `valueReads`, each service that reads it and the path in its input binding ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).

### `$platform` marker

What the deploy writes in a service's input document in place of a platform variable's value: `{ "$platform": { "name": "SMTP_PORT" } }`. A platform secret's marker adds `"secret": true`. The marker of a plain variable declared with a `schema` adds `"schema"`, the variable's JSON Schema, and boot uses it to decode and validate the variable's text. A marker with both `secret` and `schema`, or whose schema accepts both text and other values, is malformed and refused wherever a document is read. See [ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md).

### The variable's JSON Schema

The plain JSON Schema a [platform variable node](#platform-variable-node) keeps in its `props` as `schema`, when `variable()` is given one. The constructor asks the schema's library for the JSON Schema it emits through Standard JSON Schema, keeps only the keywords of draft 2020-12 that validate, and renames its `$defs` entries `d0`, `d1` and so on. The [`$platform` marker](#platform-marker) carries it, and boot and `prisma dev` validate the variable's decoded value against it ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)). In code: `VariableJsonSchema`.

### Kind of a variable's JSON Schema

What decides how a typed platform variable's text is read, decided from [the variable's JSON Schema](#the-variables-json-schema) alone by one function, `schemaKind()`. A **text-only** schema accepts only text, such as a string or a string enum, and the value is the text exactly. A **never-text** schema accepts no text, such as a number, a boolean, an object, an array or `number | null`, and the text is read as JSON. A **mixed** schema accepts both, or its kind cannot be told, such as `string | number`, `string | null` or an empty schema; the constructor refuses it, and a marker that holds one is malformed ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).

### Platform secret

A [platform variable](#platform-variable) whose value is handled as a secret: boxed in the service and redacted wherever Composer prints. Built with `variable.secret({ name })`. The term marks the variables whose text must never appear in output ([ADR-0029](../90-decisions/ADR-0029-a-secret-is-an-environment-sourced-value-the-framework-never-stores.md)).

### A variable on the platform

Any variable that Prisma Cloud stores: a name and a non-empty text. It is held in a project's [variable group](#variable-group), as an override on one branch, or on one service as a [service variable](#service-variable). That includes the ones Composer sets, which are not [platform variables](#platform-variable). The term names the platform's storage, as distinct from what the app reads. Prisma Cloud calls these environment variables. One in a group or on a branch is also called a **row**.

### Variable group

Prisma Cloud's term for a named set of variables in a project that branches receive. Every project has a `production` group and a `preview` group. A user can also add a **custom group** and say which branch names it is for: one name, or every name that starts with some text. A branch receives exactly one group. The production branch receives `production`, and any other branch receives the custom group that matches its name best, or `preview` when none does. Groups do not combine. The user owns what is in a group: Composer stores nothing there. Before a deploy, Composer asks Prisma Cloud which variables the environment's branch receives, and checks the [platform variables](#platform-variable) against the answer ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).

### Service variable

Prisma Cloud's term for a variable stored on one service. It is sent with the request that creates one of the service's deployments and stays for later ones, until a request removes it. Only that service receives it, and it is used before a variable of the same name from the branch. A service has at most 50. Composer stores every variable it sets this way: the `COMPOSER_` variables and the [template variables](#template-variable). Deploy state holds, for each service, the names of those Composer may have stored there, so a deploy can remove the ones the app no longer uses and leave the user's alone. A stored variable whose name starts with `COMPOSER_` always counts as Composer's ([ADR-0073](../90-decisions/ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md)).

### Value resource

Core's name for a [Resource](#resource) node that is also a value: provisioning it returns a [value](#value), not a reference to an interface. Only the [app root](#app-root) can provision one. It provides no interface and has no dependencies. A platform variable node is the one value resource today. The term lets core state its rules without knowing about Prisma Cloud ([ADR-0062](../90-decisions/ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)). In code: `valueResource()`, `isValueResource()`, `ValueResourceNode`, and `Graph.valueReads`, whose entries are `{ reader, resource, path }`.

### Root input field

A field of the app root's `input`. The `config` adapters fill it when the deploy or `prisma dev` runs. It is the one way for the operator to supply a value the deploy reads; a value the service reads at boot is a [platform variable](#platform-variable) instead ([ADR-0062](../90-decisions/ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)). In code: `AppConfigurationRead.rootInput`.

### The app configuration

The merged values the `config` adapters return for the environment, a later adapter winning by top-level key. "App" is what Composer calls the application, the outermost module, whose input it fills. It fills the root's input, checked by the root's schema: each [root input field](#root-input-field) comes from it. Under `prisma dev`, the target's dev preflight also reads each plain [platform variable](#platform-variable) a service reads from it, under the variable's name. No source reads it, and on a deploy nothing fills a platform variable from it: the operator sets a platform variable on the platform. With no `config` list it is the process environment, secrets included, so only the root fields its body passes on by name reach the graph. The command reads it in its own process, `prisma dev` again at each rebuild. `lower()` and the worker thread of a `prisma dev` converge receive what Load read from it as a value. In code: `AppConfiguration`, `LoadOptions.configuration`.

### The app secrets

The merged values the `secrets` adapters return, text only. The name a secret source reads is its **secrets key** (`secretSource()`'s `secretsKey`; `variable.secret({ name: 'NAME' })` passes `NAME`). The deploy does not copy the app secrets to a [platform variable](#platform-variable): the operator sets a platform variable on the platform, and the deploy reads the app secrets only to know which values to redact and to refuse in a root input field. `prisma dev` hands the local target only the **named secrets**, the values under the secrets keys of the graph's [platform secrets](#platform-secret), as a value in memory (in code: `NamedSecrets`). The app secrets hold values Composer may carry; only the values under the secrets keys the graph names become known secrets. `prisma dev` compares the whole app secrets between rebuilds to notice a change, which reads them without making them known secrets. Composer never passes the app secrets to Load or a schema, never writes their values to a file, and redacts the values under the secrets keys wherever it prints. With no `secrets` list it is the process environment. In code: `AppSecrets`.

### Secrets key

The name in the app secrets that a secret source reads: `variable.secret({ name: 'NAME' })` reads `NAME`, which is also the name of the [platform secret](#platform-secret) the service reads at boot. Nothing writes the value under it to the platform. See [the app secrets](#the-app-secrets). In code: `secretSource()`'s `secretsKey`, and `secretsKeys(graph)`, every secrets key of the graph's secret sources, which includes every platform secret the root provisions, also one that no service reads.

### Named secrets

The app secrets under the secrets keys of the graph's [platform secrets](#platform-secret), each with text. Only `prisma dev` uses them: it passes them in memory to the worker thread that runs each converge ([ADR-0067](../90-decisions/ADR-0067-prisma-dev-converges-in-a-worker-thread.md)), and the local target gives each service the ones its own markers name. Nothing fills a [platform variable](#platform-variable) from them, and no file or environment variable carries them. See [the app secrets](#the-app-secrets). In code: `NamedSecrets`.

### Known secrets

The values one command knows are secrets: the value under each secrets key of the graph's [platform secrets](#platform-secret), in the app secrets or the app configuration. On a deploy Composer uses them to redact its output and to refuse a root input field that holds one; nothing fills a [platform variable](#platform-variable) from them. Nothing else is a known secret: a plain value in the same `.env` file, or the shell's `SHLVL=1` under `secrets: [dotenv(), environmentVariables()]`, is not. A deploy refuses a root input field when a value contains a known secret: one of eight characters or more anywhere in the value, a shorter one only as the whole value. The CLI redacts the known secrets wherever it prints, together with **credential-looking values**: text of eight characters or more under a variable name that looks like a credential's, which might not be secrets ([ADR-0062](../90-decisions/ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)). In code: `KnownSecrets`, and `SecretRedaction`, which holds both kinds.

### Config adapter

A function in the `config` list of the `deploy` section. It receives the environment's name and the directory of `prisma.config.ts`, and returns that environment's values, which merge into the app configuration. `environmentVariables()` and `dotenv()` ship with Composer; `dotenv()` reads `.env` files through `dotenv-flow`. An adapter is a mechanism, not a setting: the values stay wherever it reads them ([ADR-0062](../90-decisions/ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)).

### Secrets adapter

A function in the `secrets` list of the `deploy` section, with the same shape as a config adapter. Both lists use the `ConfigAdapter` type. What the secrets adapters return merges into the app secrets; every value must be text. Composer reads only the values under the secrets keys the graph names, and redacts those.

### Brand

A property that marks an object as something Composer or an extension made, such as a node, a [value](#value), a pointer or a secret box. Its key is a symbol registered with `Symbol.for`, typed on the global interface `PrismaComposerBrands`, so every installed copy of Composer recognises the object and gives it the same type. See [ADR-0076](../90-decisions/ADR-0076-a-brand-is-one-type-in-every-installed-copy.md).

### Topology

The graph of Modules and Resources wired together through their dependencies and exposed interfaces.
The framework infers it from TypeScript and emits it as a static artifact for the
platform to provision.

Every node in the topology either has a managed lifecycle or names a value the operator sets on the platform. The first kind is what lets the whole graph be recreated in a fresh environment and reproduced in the local emulator (see the [goals](../00-purpose/goals.md)). The second kind is a [value resource](#value-resource), such as a [platform variable node](#platform-variable-node): Composer cannot create its value, so a new environment needs it set first, and preflight lists it by name before anything is created. Anything else without a lifecycle is part of a node's [Input](#input), not a node.

### Address and logical ID

A node's **address** is its identity: the path of names from the root down to the node, such as `shop`, `shop.catalog` or `shop.auth.api`. The first name is always the name the whole application is deployed under. Changing a node's address, by renaming it or moving it into another module, makes it a different node: the next deploy deletes what the old one created, including a database's data. Deploying the application under a new name is different: it creates a new Project and leaves the old one in place.

On Prisma Cloud, the address is stored as the **logical ID** (`logicalId`) of the Project, App, Database or Bucket that the node becomes. (An App is the platform's object for one service.) A node has the same logical ID on every branch, which is how the platform can match `shop.catalog` on a preview branch with `shop.catalog` in production.

Two other identifiers can look like an address:

- A **display name** is a label. Composer often sets it to the address, but anyone can change it on the platform, so it does not identify anything.
- An **Alchemy resource ID** names one resource in a deploy. One node can become several resources. The main one has the node's address as its ID, such as `shop.catalog` for a database, and the others add their role to it, such as `shop.catalog.connection`. Alchemy's documentation calls this a "logical ID", but it is not the platform's `logicalId`.

[ADR-0057](../90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) has the rules: which characters a name can contain, and how environment variable keys and platform names are built from the address.

## Connections

A **connection** is an edge that wires one node's **dependency** to another node's
**exposed interface**. Every node — Module, Service, or Resource — depends on
interfaces and exposes interfaces, and the wiring rule is uniform at every level: a
dependency must be connected to an exposed interface that satisfies it — a
sibling's, a Resource's, or one the enclosing Module forwards in from its own
boundary. There are two families of connection.

### Interface

The typed thing a connection carries: an RPC contract, a raw HTTP connection, a
data contract. In code it is a `Contract`, a value with a `kind` and a
`satisfies()` check. An interface in Composer's terms is what the ports-and-adapters
literature calls a port: it can be exposed, or required as a dependency, by any
node. That is the one place the word is used; Composer does not say "port" for
an interface, because it has HTTP and TCP ports too
([ADR-0063](../90-decisions/ADR-0063-a-node-depends-on-an-interface-or-exposes-one.md)).

### Dependency

A node's need for an interface, declared with `deps`. Either a *communication*
dependency (on another node's exposed interface) or a *data* dependency (on a
Resource's exposed data contract). A dependency is wired at `provision()` for a
service or a module, and at construction for a resource that has one.

### Exposed interface

An interface a node offers for others to depend on, declared with `expose` on a
service or a module; a Resource exposes the one interface it `provides`.
Communication interfaces are exposed by Services and Modules; data interfaces by
Resources. A node may expose nothing.

### Communication connection — style: request/response | stream

A Module-to-Module connection — or, at the boundary, public **ingress**. Its **style**
is declared by its contract: a contract may declare `style`, and a connection's style
is the style of the exposed interface's contract. A contract may also declare none.

- **request-response** — synchronous. Service RPC declares it.
- **stream** — asynchronous, durable events.
- **none** — raw HTTP declares no style, because an arbitrary HTTP server may do
  either.

The application topology labels each communication edge with the exposed interface's
declared style, and leaves the style off when there is none.

The communication style is *not* mediated by a Resource; the underlying transport
(durable stream infra, etc.) is a lowering detail, never a modeled node.

### Data connection — method: TCP | HTTP

A Module consuming a Postgres Resource.

- A **data dependency** (on a Module) = a **connection method** (`TCP` — direct Postgres
  wire; `HTTP` — PostgREST-style) plus a **Data Contract** it must satisfy.
- A Postgres Resource's **exposed data interface** = the set of **contract hashes** the
  Resource is provisioned (and verifiable) to satisfy.
- The wire is valid iff the exposed interface's offered hashes satisfy the dependency's contract.
- The concrete connection (URL) is injected when wired — never embedded in the Module
  (no-globals).

### Ingress / Egress

**Ingress** = a service's exposed HTTP interface made reachable from the public (e.g.
the website) — a real edge at the topology's public boundary. It is authored as a
`publicUrl()` node: a resource, a driver by role, that depends on the HTTP interface
a service exposes and exposes nothing, serving a named
hostname or one the platform generates
([ADR-0060](../90-decisions/ADR-0060-public-traffic-reaches-a-service-through-a-public-url.md)).
**Egress** = a Service's declared
**outbound dependency** on something outside the topology (an external URL/API).
Egress is *not* an edge to a node — the far end isn't in the graph; it's a property
of the Service plus the Input (URL + credentials) it carries. To represent
that external thing as a node, provision it (a Resource) or wrap it in a Service.

## Contracts

### Data Contract

A **Prisma ORM** contract — a deterministic, hashable description of the schema
slice a Module may access (identified by its `storageHash`). A Module's data dependency
declares the contract it requires; this is also the per-Module least-privilege scope.

Whoever **owns** a database owns the migration that makes it satisfy the contract — *who owns the wiring owns the migration*. A database that belongs to no Module has no migration owner, which is why every database is owned by exactly one Module (the app root when it is shared; see Aggregate Contract).

### Aggregate Contract

A database has exactly **one owning Module** — the Module it lives inside, or, when it is shared, the enclosing **[app root](#app-root)** that wires it to its consumers. The owner owns the schema and the migration; each consumer connects via a data dependency declaring the contract slice it needs. The owner's schema must satisfy the **aggregate** — the union of every consumer's contract — and consumer slices must not overlap (a Prisma ORM concept). The cloud can verify the live DB satisfies the aggregate via the contract signature and ledger.

### Ref

A **ref** is Prisma ORM's committed file, `migrations/app/refs/<name>.json`, naming the contract an environment's database must reach, with any invariants the database must hold and any policies it must have. The team writes and moves it, for example with `prisma migration ref set <name> <migration>`; a deploy never writes one. It is the ORM's concept, not Composer's: the ORM's migration model, which `prisma skills sync` installs as `prisma-8/references/migration-model.md`, defines it. An **invariant** is a named postcondition a `data`-class migration step establishes, such as a backfill, which the database's contract signature records once the step runs.

### `targetRef`

The prop of a `postgres()` resource that names what every deploy migrates the database to: a [ref](#ref) name, or `@contract`, the ORM's name for the contract the commit emits. It is required, may be a deploy-time [value](#value) such as one computed from `environment.name`, and accepts nothing else that `prisma db migrate --to` takes. A Module that provisions its own database targets `@contract`, because the app that uses the Module cannot commit refs into the Module's package. See [ADR-0022](../90-decisions/ADR-0022-data-deps-carry-a-prisma-orm-contract.md).

## Planes & process

### Authoring / Provisioning / Hosting planes

The three layers the framework spans: what you write (the framework), how it's wired and
provisioned (Alchemy/Effect), what runs (Prisma Cloud). See `layering.md`.
The deploy report calls a thing on the hosting plane a **Deployment entity**
(`DeployedEntity`).

### Run report

The file `prisma deploy --report <path>` (or `PRISMA_COMPOSER_REPORT_FILE`) writes: one deploy's outcome as JSON, for a tool that reads a deploy rather than watching it, such as a pull-request comment. Its shape is versioned (`version: 3`) and published as `@prisma/composer-cli/cli/run-report.schema.json`. Not the *deploy report*, which is what a deploy prints and the result its report hook receives (`DeploymentResult`). In code: `RunReport`. Code: `DEPLOY.REPORT_UNWRITABLE`.

### Lowering

The compilation from one plane to the next: authoring topology → provisioning
resource graph → hosting primitives. Analogous to Prisma ORM lowering a contract
to a plan.

### Converge

Making an environment match the lowered stack: Alchemy plans what to create, update, replace and delete, then applies it. Converging is plan and apply only; lowering comes before it. `prisma deploy` converges in its own process through Alchemy's programmatic API, on the main thread; `prisma dev` runs each converge in a new worker thread of its process, so that it imports the app as it is on disk ([ADR-0067](../90-decisions/ADR-0067-prisma-dev-converges-in-a-worker-thread.md)); the `destroy` operation converges the same way as `deploy`, in the process that calls it ([ADR-0068](../90-decisions/ADR-0068-destroy-runs-alchemy-in-process.md)). The *app converge entry* is the app install's `lower`, its in-process converge, and the local target's providers and state store for `prisma dev`, loaded from `@prisma/composer/internal/converge` (in code: `AppConvergeEntry`) ([ADR-0066](../90-decisions/ADR-0066-deploy-runs-alchemy-in-process.md)). Codes: `DEV.CONVERGE_FAILED`, `DEV.CONVERGE_RUNNING`, `DEPLOY.CONVERGE_RUNNING`, `DEPS.CONVERGE_UNRESOLVABLE`, `DEPS.CONVERGE_CONTRACT_MISMATCH`.

### Control plane / Execution plane

Two the framework modes. **Control plane**: import the topology, validate, build the
graph, emit the artifact, drive provisioning/inspection. **Execution plane**:
instantiate implementations, satisfy the graph, inject dependencies, run
entrypoints. Kept as separate import surfaces to avoid drift (and for
tree-shaking).

Refined into **four import planes** — **authoring** (write the model),
**control** (load/interrogate/mutate it at build time), **deploy** (convert it to
Alchemy), **execution** (run it). Authoring and execution share the same package entries, listed in
[`core-model.md`](../10-domains/core-model.md#deploy-code-never-reaches-the-running-app).
`@prisma/composer/control` is the entry for running Composer's operations, such as deploy and dev, from code
([ADR-0043](../90-decisions/ADR-0043-the-control-subpath-is-the-programmatic-deploy-surface.md)).

### Entrypoint

An addressable unit the platform can execute (by id/kind), defined by an artifact
reference plus its declared dependencies. The execution-plane handle for a
Service.

### Environment (formerly Stage)

A place the app runs: `production`, `staging`, a preview such as `pr-42`, or
`dev` on a developer's machine. Chosen with `--environment`, never authored in
the topology — the same graph deploys to any environment. Every environment has
a name and none is special: `prisma deploy` defaults to `production` and
`prisma dev` to `dev`. `dotenv()` reads `.env.<environment>` for the environment being deployed, and skips `.env.local` for the environment `test`. Under `prisma dev`, each environment is a separate local
copy of the app, with its own services, databases, buckets and ports. On Prisma Cloud, `production` resolves to the Project's
default **Branch** and any other environment to the Branch whose `gitName` is
its name. "Stage" is the old word for the same concept, and "branch" is Prisma
Cloud's; Composer uses neither
([ADR-0059](../90-decisions/ADR-0059-a-deployment-environment-is-called-an-environment.md)). See
[ADR-0023](../90-decisions/ADR-0023-a-prisma-app-is-one-project-a-stage-is-a-branch.md)
and
[ADR-0024](../90-decisions/ADR-0024-a-stage-is-a-deploy-time-environment-resolved-to-project-and-branch.md). In a module body, `environment` holds the deploy's facts as Values (`environment.name`) and never environment variables, which user code never reads.

### Container — Project / Branch

The two Prisma Cloud objects an environment resolves to before Alchemy runs:
the app's **Project** (one per application, found by name or created) and that
environment's **Branch** (the Project's default Branch for `production`;
otherwise found by `gitName` or created). The
deploy CLI resolves and ensures both; Alchemy provisions only the resources
inside them and never creates or destroys a container itself.

### RoutingUrl

The Prisma Cloud record that sends one hostname to one service, several per service, on the service's Branch. The Prisma Console calls it a **custom domain**, and so does text a Composer user reads. A public URL with a named hostname lowers to one, whose `logicalId` is the public URL's address. It is `pending` until its conditions are met, among them a verified domain ownership and a CNAME to the platform's switchboard, then `active` ([ADR-0060](../90-decisions/ADR-0060-public-traffic-reaches-a-service-through-a-public-url.md)).

### Domain ownership

The workspace's record that it owns a domain, proved by a TXT record at `_prisma-verification.<domain>`: `unverified` until the platform finds the record, then `verified`, and `expiring` for a while if the record goes. It may cover one hostname or, as `*.example.com`, the hostnames one label below a domain. A RoutingUrl serves only under a verified one. It belongs to the workspace, not to an app or environment: a deploy asks the platform to create one for a new hostname, and Composer never records or deletes it ([ADR-0060](../90-decisions/ADR-0060-public-traffic-reaches-a-service-through-a-public-url.md)).

### Caller credentials

What the caller of a deploy or destroy has already authenticated: a workspace and a platform API client (`CallerCredentials`). For `prisma deploy` they are the active credential's workspace and the engine's `ctx.api`. The framework hands them unchanged to every extension hook that talks to the platform: the container lifecycle, `preflight`, reporters, `providers` and the state store. When the caller has none, each extension uses its own credential protocol, for Prisma Cloud `PRISMA_SERVICE_TOKEN` and `PRISMA_WORKSPACE_ID` ([ADR-0066](../90-decisions/ADR-0066-deploy-runs-alchemy-in-process.md)).

## Authoring surface — the next layer

How a developer actually writes the [Core nouns](#core-nouns). The concrete
vocabulary — `compute` (a Service), `postgres` (a Resource) — comes from a **target
pack**; `@prisma/composer` is a target-agnostic router beneath it. Service-to-service
connection kinds (service RPC, raw HTTP) are target-agnostic and ship with
`@prisma/composer`. See [`core-and-targets.md`](core-and-targets.md) for that split and
[`authoring-surface.md`](authoring-surface.md) for the full narrative.

### Extension

A package that adds support for something core does not know about: a deployment platform, or a way of building a service. An app lists its extensions in `prisma.config.ts`, and core finds the code that handles a node by the extension and type the node names ([ADR-0017](../90-decisions/ADR-0017-control-plane-loads-through-the-app-config.md)). An extension for a deployment platform is a [target pack](#target-pack).

### Build adapter

The part of a service's description that says how the service is built, such as `node(...)` or `nextjs(...)`. The extension it comes from assembles the built files for a deploy. A build adapter can also declare a dev server, which `prisma dev` runs instead ([ADR-0056](../90-decisions/ADR-0056-prisma-dev-runs-a-service-with-its-build-adapters-dev-server.md)).

### Target pack

A pack (e.g. `@prisma/composer-prisma-cloud`) that supplies the concrete vocabulary for one
deployment platform as **data**: `compute` (a Service), `postgres` (a Resource).
Each is an ergonomic constructor returning a plain object whose
metadata routes it to an Alchemy Stack/Provider (and, for a Resource, a runtime
hydrator). Core imports no target; swap the pack and core is untouched.

### Lowering — routing

Core's whole job at deploy: **Load** the graph, then for each node instantiate the
Alchemy object its metadata references (a Service → its `host` provider, a Resource →
its `provider`). No per-target branch, no provisioning logic in core — it follows
references the target handed it. See [`core-and-targets.md`](core-and-targets.md).

### service

The abstract **Service** kind. The concrete constructor is target-provided —
`compute(deps, handler)` on Prisma Cloud — and returns a plain data object (the
manifest): inspectable (the control plane reads its dependencies and exposed interfaces) and runnable (the runtime
invokes it), but importing runs nothing. The Service body is opaque to the framework (a
**black box**); the framework sees only its boundary.

Not to be confused with `service()` from `@prisma/composer-prisma-cloud/control`, which declares a [template Service](#template-service) entry for `config()` and returns no Service node.

### module

The library function that defines a **Module** — the same wiring surface as `service`, but transparent (the framework sees the internal topology) and with `provision` in scope. Its body wires the nodes it owns; it runs no code of its own. It defines every module below the root; the root, the App, is built with `appRoot()` (see [App root](#app-root)).

### Direction by position

The single wiring mechanic. A node declares what it depends on and what it exposes
(see [Connections](#connections)), and the authoring surface infers which is which
from **position** — a [connection type](#connection-type) named in `deps` is a
dependency (it arrives hydrated), one named in `expose` is an exposed interface
(the body implements it). No explicit direction markers; the same rule holds for
Services and Modules.

### Connection type

A neutral, direction-agnostic value describing one end of a connection — its kind
(`rpc`, `http`, `data`) and its named interface — e.g. `Auth =
http(AuthInterface)`. Not a raw TypeScript interface. Because either side may author
it, the interface can be declared on the **consumer** side and the provider made to
conform (dependency inversion).

### provision

The Module-scoped operator that turns a dependency descriptor into an **owned Resource** (`provision(rawPostgres())`) or instantiates and wires an owned node (`provision(svc, { db })`). In an app root, provisioning a [value resource](#value-resource) returns its value with `id` on it (`provision(variable({ name: 'EMAIL_FROM' }))`). Ownership and provisioning are a Module concern; a Service only *requires*. Forwarding is just passing a Module's dependencies down and returning owned nodes' exposed interfaces up.

### run — the boot loop

The boot method the platform runs, carried on the pack's runnable service node
(`main.run(address, boot)`, called by the deploy-printed bootstrap; on Prisma
Cloud the bootstrap also passes the service's input document from the
artifact's `compute.bootstrap.json`). **Core owns
structure, the pack owns encoding.** Core enumerates the config shape (semantic
names + type tags — no platform keys in the graph) via `configOf`; the pack's
`run` **deserializes** the platform environment, with the artifact's input
document in place of any variable under its key, into a typed `Config` by its own serializer (keyed from the address), the single
sanctioned environment read; then
core's `hydrate` turns each dependency's typed values into a client — with the
app-supplied driver factory — and calls the handler. Config validation is the
pack reversing its own serialization (present, right type), failing loudly. A
framework server (Next.js) is wired in as an exposed HTTP interface, its deps reached via a
DI accessor (`use(…)`), never the environment. Env vars carry config into the VM
but **terminate at hydration** — user code is dependency-injection only.

### Load / Hydrate

The two-phase lifecycle. Running a `define` **Loads** an in-memory graph (a graph of
streams, request/response being the bounded case) and the framework validates its
integrity — every dependency satisfied, interfaces compatible, nothing dangling — with
nothing executed but module bodies, `resolve()` functions and module input schemas. **Hydrate** attaches adapters and pushes data through the dependencies
and out of the exposed interfaces. One graph serves both a test harness (a fake
substituted at any dependency) and a real deployment.

## Provisioning plane — the compile target (Alchemy / Effect)

The exact substrate the authoring nouns lower **down to**, grounded in what our providers already use (`packages/1-prisma-cloud/0-lowering`, with the `alchemy` and `effect` versions pinned in `pnpm-workspace.yaml`). Building the next layer of abstraction means defining each authoring noun as *the compile-target terms it emits*. Two families: Alchemy's IaC definition language, and the Effect primitives Alchemy is itself built on.

For each term: what it is, and — where it applies — `→` the the framework authoring
noun that lowers onto it. The reverse table (authoring → provisioning → hosting)
is in `layering.md`; this is the term-by-term catalogue.

### Alchemy — definition language

- **Stack** — the root of an Alchemy program; a set of Resources deployed as a
  unit. `Alchemy.Stack(name, { providers, state }, Effect.gen(…))`. `lower()`
  emits one Stack for the whole app; `prisma deploy` drives it over the
  app module the config's `entry` names (no hand-written stack file — ADR-0003).
  `→` **Topology / app root**.
- **Resource\<Type, Props, Attributes>** — a managed entity with a string type tag, desired-input **Props**, and cloud-returned **Attributes**. Declared, then `yield*`-ed. Composer's Prisma Cloud resources are its own copy of Alchemy's, in `@internal/prisma-provider` ([ADR-0071](../90-decisions/ADR-0071-composer-owns-its-prisma-cloud-resources.md)): `Prisma.Project`, `Database`, `Connection`, `App`, `Deployment`, `EnvironmentVariable`, `Bucket`, `BucketAccessKey` and `CustomDomain`.
  `→` a **Service** lowers to `App` + `Deployment`, whose `variables` hold what Composer sets for it; a first-class **Resource** (Postgres) lowers to `Database` + `Connection`. An `EnvironmentVariable` is declared only under `prisma dev`, for a service that runs a dev server.
- **Props** — the desired configuration passed at declare time; diffed against
  the last deploy to detect change. (A rebuild registers as a change because the
  artifact is content-addressed: new bytes, new `artifactPath`.) `→` a node's **dependencies** +
  **Input**.
- **Attributes / Output\<T>** — values the cloud returns (`appEndpointDomain`, `deploymentId`, ids); lazy references that flow into other Resources' Props. Resource-to-resource wiring is Output → Props. `→` a node's **exposed interfaces**; a **connection** (exposed interface→dependency) lowers to Output→Props: a value the consumer reads at runtime becomes one of its `Deployment`'s `variables`, such as `COMPOSER_SHOP_WEB_AUTH_URL`.
- **Provider** — implements a Resource type's lifecycle; an Effect `Layer`. `@internal/prisma-provider` has one per Prisma Cloud resource, and `@internal/lowering` bundles them with Composer's other providers into one `Provider.ProviderCollection`, named `PrismaComposer`. The framework layer sits *above* providers, not inside them.
- **Stage** — an isolated instance of a Stack (`dev`, `staging`, `prod`,
  `pr-42`) with its own state and physical names. `→` **Environment**.
- **State store** — persists each Resource's state per stack+stage so the engine can diff the next deploy. `prismaCloud()` defaults every deploy to platform-hosted state behind the Management API, scoped to the stage's Branch (`@internal/lowering/state`, ADR-0045); an explicit state layer always overrides it. Control-plane infra, never a topology node.

### Alchemy — engine verbs (provider lifecycle)

- **reconcile / delete / diff / read** — the convergent lifecycle the engine
  drives in dependency order (`read`+`diff` to plan, `reconcile`/`delete` to
  apply). We implement them inside `Provider.effect` (observe → ensure →
  return). Author-facing only for provider authors; the next layer never calls
  them directly.

### Deliberately **not** our compile target

These two Alchemy concepts exist but our stack does not use them — and that gap
is where the framework's own binding layer gets built.

- **Platform** — Alchemy's Resource-that-carries-runtime-code (Cloudflare
  Worker, AWS Lambda, Container). Alchemy's `Prisma.Compute` is one, but
  Composer lowers to the **ordinary Resources** (`App` + `Deployment` +
  artifact) instead — see the compute-family decision in the adoption notes:
  a service's own origin is an input to its own environment, which one
  composite resource cannot express.
- **Binding** (`bind()`) — Alchemy's "the binding *is* the client" for a
  Platform: one call emits permissions + env and hands back a typed SDK client.
  We do **not** use it. The framework's binding/DI (capability `Tag` + `Layer` +
  execution-plane host shim) is **our own** layer precisely because our compute
  is plain Resources, not a Platform. `→` this is the seam for **binding
  injection** and the **execution-plane host**.

### Effect substrate (what Alchemy is built on)

- **Effect\<A, E, R>** — the effect type; `Effect.gen`, `fail`/`die`/`flatMap`.
  Every term above is expressed as Effects.
- **Layer\<ROut, E, RIn>** — builds services; both Providers and capabilities are
  Layers (`Layer.effect`, `mergeAll`, `provide`, `provideMerge`, `orDie`).
  `→` a **capability provider** (a Resource's exposed interface) is a Layer.
- **Context.Tag** — the typed service key that names a capability. `→` a
  **capability** (`Database`, `AuthApi`); a Service's **dependency** is a Tag in its
  `R` channel; a **connection** type-checks as "provided Layer satisfies required
  Tag".
- **Config** (`effect/Config`) — reads env/secret values at the boundary. `→`
  **Input**; the host shim builds each binding's Layer from Config.
- **Redacted** (`effect/Redacted`) — wraps a secret so it doesn't print. `→`
  a secret field of a node's **Input** (e.g. `DATABASE_URL`).
- **Schedule** (`effect/Schedule`) — retry/poll policy (we poll a compute
  version until `running` before promoting).
- **Data.TaggedError** (`effect/Data`) — typed, tagged errors (our
  `PrismaApiError`). `→` the error channel of a provider/binding.
- **Scope** — resource lifetime for a Layer (`Layer.scoped` + finalizers). `→`
  where a binding owns its connection pool and teardown (the idle-connection fix,
  FT-5219, belongs here — written once).
- **ManagedRuntime** — builds a runtime from a composed Layer once, so clients
  are memoized. `→` the **execution-plane host** runs each request handler on it.

## Deferred / open

- **Connection-method taxonomy** — only `TCP` and `HTTP` for now. "Pooled" is a
  URL param on TCP, not its own method; WebSocket and others are deferred until we
  work more examples.
- **Encapsulation as convention** — "a Module never exposes raw data to peers (front
  it behind communication)" is a *convention/policy* we may layer on, not an
  enforced primitive. (That every database has exactly one owning Module is now
  settled, driven by migration ownership — see Aggregate Contract.)
- **The set of interface kinds** — deliberate and curated, added consciously; not an
  open plugin surface, but not sealed forever either.

## Superseded terms

- **Input** and **Output** (as the two ends of a connection) → **dependency** and
  **exposed interface**. The dataflow and ports-and-adapters traditions give the
  same two ends opposite names, so the words were ambiguous; see
  [ADR-0063](../90-decisions/ADR-0063-a-node-depends-on-an-interface-or-exposes-one.md).
  "Input" still names a service's or module's configuration document (`input`). **Input** now names what a node's `input` schema declares ([Input](#input)).
- **System** (and its predecessor **Hex**) → use **Module** (the unit of
  composition). "System" and "Hex" were earlier working names; see
  [ADR-0025](../90-decisions/ADR-0025-name-the-unit-of-composition-module.md),
  which supersedes the unit noun in
  [ADR-0014](../90-decisions/ADR-0014-one-authoring-primitive.md).
- **App** is no longer superseded: it names the **outermost Module** — the whole application you build and deploy, built with `appRoot()`; see [App root](#app-root). Use **Topology** for the wired graph and **Module** for a unit; **App** for the composed whole.
- **Descriptor** → an internal/substrate term; avoid in the authoring vocabulary
  (and note Prisma ORM uses "Descriptor" for its own components).
- **Durable Stream as "the backbone"** → streams are *one of two* transports
  (alongside request/response), not the universal substrate. See the streaming
  reconciliation note in the decisions log.
