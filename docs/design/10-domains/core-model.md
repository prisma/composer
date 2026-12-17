# Core model

Composer's core turns the code that describes an app into a running deployment, without knowing which platform it deploys to. Everything specific to a platform lives in an [extension](../03-domain-model/glossary.md#extension), such as `@prisma/composer-prisma-cloud`. [Core and targets](../03-domain-model/core-and-targets.md) explains why the two are separate. It calls an extension for a platform a *target pack*.

This document explains how core and an extension work together: how an app is described, how core checks it, how a deploy runs, and how a deployed service finds its configuration. The types themselves are documented in the code, in [`packages/0-framework/1-core/core/src`](../../../packages/0-framework/1-core/core/src).

## A service is a description, and the app owns the code that runs

A service says what it needs and how it is built. It contains no code that handles requests:

```ts
// service.ts
export default compute({
  name: 'catalog',
  deps: { db: rawPostgres() },
  build: node({ module: import.meta.url, entry: '../dist/server.js' }),
});

// server.ts, which the app's author writes and builds
import service from './service.ts';

const { db } = service.load();
```

The server is ordinary app code. Its author chooses the framework and the database client, and builds it with their own tools ([ADR-0005](../90-decisions/ADR-0005-users-build-the-framework-assembles.md)). A Next.js page uses the service in the same way.

These methods on the service connect the description to the running code:

- **`run`** starts the process. The deployed artifact calls it. It collects the service's configuration from the platform's environment and from the artifact, and then starts the app's own entry file.
- **`load`** returns the dependencies, and the app's code calls it. A dependency on another service is a ready-made client. `rawPostgres()` and a bucket give typed connection details, from which the app builds a client of its own ([ADR-0015](../90-decisions/ADR-0015-dependencies-resolve-to-bindings-clients-are-app-side.md)). A Prisma ORM database gives both ([ADR-0040](../90-decisions/ADR-0040-the-orm-binding-carries-the-url-and-a-lazy-client.md)).
- **`input`** returns the service's *input*: every other value the service declares that it needs, such as a region or an API key. The service declares it as one schema, and `input` validates the values against it ([ADR-0042](../90-decisions/ADR-0042-service-input-is-one-standard-schema.md)).

An extension can add its own. A Prisma Cloud service also has `origin` and `port`, for its public URL and the port it listens on.

Before it starts the app's code, `run` writes the configuration back into the process's environment, under names that don't depend on the service's place in the app. The other methods read it from there. The environment is used because any worker or child process that the app's framework starts inherits it.

A process started without `run` needs the same variables, or `load` and `input` fail. When `prisma dev` starts a dev server, it sets them itself. A Next.js build that renders pages ahead of time has nobody to set them, so a page that calls `load` has to opt out of that rendering.

A *template service* is an exception to this section. It is existing code, added to an app without changes, and reads plain environment variables ([ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md)).

## An app loads into one graph, and loading checks it

An app is made of modules. A module's body creates services, databases and other resources, and connects each dependency to the node that meets it. Importing these files only builds descriptions. Nothing is created or connected to until an app is deployed or run.

`Load` runs the module bodies and produces one graph of the whole app. Each node in it has an address, which is its path from the app's name, such as `shop.auth.api` ([ADR-0057](../90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)). Modules only group other nodes, so a deploy creates nothing for them ([module composition](module-composition.md)).

A dependency is connected to an [interface](../03-domain-model/glossary.md#interface) that another node exposes, such as a Postgres database or a set of methods that a service offers. In code, an interface is a `Contract`. Loading fails, with an error that names the problem, unless:

- every dependency is connected to an interface of a node in the app,
- that interface satisfies the one the dependency asks for, if it asks for one, and
- no two nodes depend on each other, directly or through others, because neither could then be deployed first.

Core does not treat a database differently from a service here. Only the interface decides whether a connection is valid ([ADR-0013](../90-decisions/ADR-0013-resources-are-provisioned-by-modules-deps-are-declarations.md)).

A module can also give a node a value that differs between environments, such as a name computed from the environment's name. These values are worked out after every module body has run, and from that moment no node can be added. So a value can configure a node, but it can never decide which nodes exist. An app has the same graph in every environment ([ADR-0062](../90-decisions/ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)).

## Core decides the order, and an extension does the work

Each node names the extension it came from and its type within that extension. At deploy, core uses that extension and type to look up the code that handles the node, in the list of extensions in `prisma.config.ts` ([ADR-0017](../90-decisions/ADR-0017-control-plane-loads-through-the-app-config.md)). The same lookup finds the code that assembles a service's build, so support for another web framework is an extension too, and needs no change to core.

By this point the extension has already found or created the app's place on the platform, which on Prisma Cloud is a Project and a Branch ([ADR-0038](../90-decisions/ADR-0038-containers-are-an-extension-descriptor.md)). From here it creates nothing on the platform itself. It describes *resources*, such as a database, to [Alchemy](../03-domain-model/layering.md), the engine that creates and updates them. Alchemy starts once core has been through the whole graph.

Core calls the extension once for each database, bucket or other resource node. For each service, it calls the extension in these steps:

| Step | What the extension does |
| --- | --- |
| provision | Describes the service's identity on the platform, which exists before any code runs. |
| serialize | Describes how the platform stores the service's configuration, such as environment variables. |
| package | Builds the artifact, a file that holds the built app and its configuration. This happens at once, on the machine that runs the deploy. |
| deploy | Describes the running service: the artifact to upload and start. |

A service that runs a dev server under `prisma dev` has no artifact, so for that one core calls a single step, `reserve`, in place of the last two ([ADR-0056](../90-decisions/ADR-0056-prisma-dev-runs-a-service-with-its-build-adapters-dev-server.md)).

Core calls provision for every service first. A service's identity includes its URL, so after that any service can be given the URL of any other, even one that depends on it. Then core takes the nodes in dependency order. It handles a database, or a service that others call, before the services that use it, and passes on what each one offers, such as a URL. At that point the URL is a reference, which Alchemy replaces with the real one. Core does not look inside what one step passes to the next. It does read what a node offers to others: each dependency names the values it needs, and the deploy fails if one is missing ([ADR-0033](../90-decisions/ADR-0033-lowering-types-are-defined-by-their-readers.md)).

The extension never sequences these steps itself. An extension for another platform therefore gets the same order without having to rebuild it.

Alchemy works on resources at the same time unless one uses a value from another, so the order of core's calls does not reach the platform by itself. A service must not start before its configuration is known and its dependencies are live, and the extension has to make Alchemy wait for both. [How an app becomes Prisma Cloud resources](../05-prisma-cloud/alchemy-lowering.md#a-service-is-deployed-only-after-everything-it-reads-exists) shows how the Prisma Cloud extension does it.

Core depends on Alchemy, although it must not depend on a platform. Alchemy is not a platform: it is the engine that every extension needs. With it in core, an extension supplies only its resources and the steps above, not an engine of its own.

## A running service learns its address from its artifact

A service needs its address to find its own configuration, because the address is part of the name of each variable it reads. So the address has to come from somewhere whose name the service knows before it has read anything.

On Prisma Cloud that place is the artifact, which belongs to a single service. The deploy writes the address into it, next to the *input document*, which holds the values the app gave for the service's input ([ADR-0065](../90-decisions/ADR-0065-a-compute-services-input-document-travels-in-its-artifact.md)). A few lines of startup code, which the extension adds, read the address and pass it to `run`.

For example, `COMPOSER_SHOP_CATALOG_DB_URL` holds the URL of `shop.catalog`'s dependency `db`. The platform stores it on that service, and no other service receives it ([ADR-0073](../90-decisions/ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md)). The deploy that sets a variable and the `run` that reads it use the same code to build the name and encode the value, so they cannot disagree. Core itself never sees these names ([ADR-0019](../90-decisions/ADR-0019-the-target-owns-config-serialization.md)).

A service that moves to another place in the graph gets a new address. To the platform it is then a different service, with new variables and a new deployment.

## An artifact holds no secret

An artifact is uploaded and kept, so an extension must not write a secret into one. Nor may it write a value that Alchemy has yet to fill in, because the artifact is built before Alchemy starts. Prisma Cloud's input document holds the name of a secret's variable in place of the secret, and the service reads the variable when it starts. The code that builds the document refuses a secret's value.

An artifact must also be the same, byte for byte, when nothing about the service has changed. Alchemy compares artifacts to decide whether to redeploy, so an artifact that differed each time would redeploy the service on every deploy. Next.js does not meet this yet, because each build gets a new ID, so rebuilding an unchanged Next.js app redeploys it.

## Deploy code never reaches the running app

Every service's file is part of the code that runs in production. If it imported the deploy engine, so would the running app. So the code is split by when it is needed, and each part has its own package entries:

| Part | Entries | Who imports it |
| --- | --- | --- |
| Authoring and execution: describe an app, and run its services | `@prisma/composer`, `@prisma/composer-prisma-cloud`, `@prisma/composer/node`, and others like them | the app's own files |
| Control: an extension's part of a deploy | each extension's `/control` entry | `prisma.config.ts`, which app code never imports |
| Deploy: turn the graph into Alchemy resources | `@prisma/composer/deploy` | Composer's commands, and the extensions' deploy code |

`@prisma/composer/control` is a different kind of entry, despite its name. It runs Composer's operations, such as deploy and dev, from code ([ADR-0043](../90-decisions/ADR-0043-the-control-subpath-is-the-programmatic-deploy-surface.md)).

Tests check the split:

- Core depends on no platform's package.
- The main authoring entries contain no Alchemy or Effect code and do not lead to a `/control` entry.
- Core and the Prisma Cloud extension's authoring entry use no Bun or Node APIs, so an app can run on either. Only app code chooses a runtime, which the [runtime-agnostic principle](../01-principles/architectural-principles.md) requires.
- Core never reads the environment. In the Prisma Cloud extension, only the files listed in its test may.

Because app code gets its configuration through `load` and `input`, a test can supply its own values for both, with no platform and no environment variables to imitate ([testing](testing.md)).

## Related

- [Config params](config-params.md): how a service's configuration is declared, stored and read back.
- [Connection contracts](connection-contracts.md): how a service calls another.
- [Deploy commands](deploy-cli.md): everything `prisma deploy` does around the steps described here.
- [Local dev](local-dev.md): how the same steps run on one machine.
