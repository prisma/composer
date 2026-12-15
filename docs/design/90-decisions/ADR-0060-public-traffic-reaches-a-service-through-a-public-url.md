# ADR-0060: Traffic from the internet reaches a service only through a public URL the author declares

Amended by [ADR-0063](ADR-0063-a-node-depends-on-an-interface-or-exposes-one.md): in that record's words, a public URL depends on the service's exposed HTTP interface and exposes nothing.

Amended 2026-10-29: the public URL node is a **resource** by kind, because a provider manages its lifecycle (a RoutingUrl), and a **driver** by role, because it depends on what it sends traffic to and nothing calls it. The scheduled-work decision ([ADR-0020](ADR-0020-scheduled-work-is-a-driver-not-a-resource.md)) contrasted a driver with a resource a consumer loads; it does not rule out a driver whose lifecycle is managed. Core builds "a node with its edge already set" by letting a resource declare dependency slots and wire them at construction, `resource({ inputs, deps })`, where `deps` names the producer wired into each slot as it does at `provision()`, and carry plain-data `props` (where `url` lives) that Load's second pass resolves. This amends the resource decision ([ADR-0013](ADR-0013-resources-are-provisioned-by-modules-deps-are-declarations.md)), which modelled a resource as a producer only, with no dependency slots of its own. The mechanism is specified in the public-URLs project's slice C1.

Amended 2026-11-02: the identity parameter is `id`, not `name`. Readers think of a URL by its hostname, so a separate `name` on it reads as a label, but the hostname cannot be the URL's identity (see below). The parameter's only job is the node's stable identity: it is the node's default provision ID, so it sets the address and the `logicalId`, and changing it destroys and recreates the URL. `name` reads like a label that is safe to change; `id` says what it is. Two alternatives were rejected. Taking the identity from the URL fails because two public URLs can share a target or swap hostnames, and changing a hostname would recreate the node. Taking the identity from the target, with an optional `id`, is more complicated, and adding an `id` later to a URL that serves traffic would destroy and recreate it. Other node types keep `name` for now; renaming them is recorded as a follow-up in [`.drive/deferred.md`](../../../.drive/deferred.md).

Amended by [ADR-0071](ADR-0071-composer-owns-its-prisma-cloud-resources.md): the `Prisma.RoutingUrl` resource this record takes from the upstream Alchemy provider comes from Composer's own copy of that provider. What the resource does, including how it adopts an existing row, is unchanged. The reason given below for rejecting "A Composer-owned domain resource" no longer applies: Composer now owns its Prisma Cloud resources, and RoutingUrl is added to that copy.

## Decision

A service is reachable from outside the application only through a **public URL**: a node in the module graph that sends traffic for one hostname to one service. The author provisions it where the hostname is decided, usually the root module.

```ts
// web/src/service.ts — the service exposes an HTTP connection
export default compute({
  name: 'web',
  expose: { http: rawHttpContract },
  build: nextjs({ module: import.meta.url, appDir: '..' }),
});

// module.ts — the app decides that web is public, and at which hostname
import { appRoot } from '@prisma/composer';
import { publicUrl } from '@prisma/composer-prisma-cloud';

export default appRoot('shop', ({ provision }) => {
  const web = provision(webService);
  provision(publicUrl({ id: 'site', url: 'shop.com', target: web.http }));
});
```

The public URL node `shop.site` is wired to the connection `shop.web.http`, which the compute service `shop.web` exposes.

`publicUrl({ id, url, target })` takes three plain parameters:

- `target` is the HTTP connection a service exposes. Anything in the graph that is wired to that connection can send the service requests; a public URL is the internet, wired to it.
- `url` is one of two strategies. `publicUrl.hostname('shop.com')` names the hostname to serve, and a bare string is shorthand for it. `publicUrl.prismaBuild()` says the service is reached at its `prisma.build` URL, the hostname the platform gives every service, and names none of its own. Leaving `url` out is an error.
- `id` is the node's default provision ID, so it gives the node its address, `shop.site`. An `id` passed to `provision()` overrides it, as it overrides a node's `name`. Changing the provision ID destroys the public URL and creates a new one. Errors raised while the node is built name the `id`; later errors name the address.

The hostname usually differs per environment, so `url` is usually a `resolve()` value ([ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)):

```ts
const url = resolve([environment.name], ([name]) =>
  name === 'production' ? 'shop.com'
  : name === 'staging' ? 'staging.shop.com'
  : publicUrl.prismaBuild());

provision(publicUrl({ id: 'site', url, target: web.http }));
```

A service with no public URL is reached only by other services in the app.

## Reasoning

**A public URL is a thing of its own, with its own lifecycle.** A custom domain and the `<id>.<region>.prisma.build` address a service gets from the platform are the same kind of thing: a hostname at which the service answers from the internet. One node with two strategies covers both, and the hostname is a property of the node, not a separate kind of object. Adding, changing or removing a hostname is a change to that node and to nothing else.

**The URL points at the service; the service never points at its URL.** Traffic flows from the internet into the service, so the public URL depends on the service's exposed connection and the service knows nothing about it. This is the shape of a load balancer in front of a server, and of Composer's own `cron`, which depends on the worker it calls while the worker knows nothing about the scheduler ([ADR-0020](ADR-0020-scheduled-work-is-a-driver-not-a-resource.md)). Like `cron`, a public URL's result is not captured and not exposed from its module, because nothing inside the graph consumes it.

**The module boundary decides what can be public.** `target` must be a reference to an exposed HTTP connection, and inside a module the only such references are the ones its children expose. So a reusable module decides which of its services *can* be made public, by exposing their HTTP connections, and the application decides which ones *are*, and at which hostname. A forwarded connection resolves at Load to the concrete service that serves it ([module-composition.md](../10-domains/module-composition.md)), so a public URL on a module's exposed connection lands on the right service:

```ts
const identity = provision(auth(), { /* … */ });
provision(publicUrl({ id: 'authUrl', url, target: identity.api }));
```

`identity.admin` is a service RPC connection, not HTTP, so wiring a public URL to it fails the type check.

**Two strategies, no implicit default.** `publicUrl.hostname(…)` and `publicUrl.prismaBuild()` are both requests the author makes. What is ruled out is omission: there is no "leave it out and see what happens". A preview environment whose `resolve()` returns `publicUrl.prismaBuild()` is reachable at the platform's hostname with no configuration and no ownership claim; one that names a hostname is reachable once that hostname is verified and set up.

**One hostname per public URL.** Each hostname has its own ownership claim, setup state and certificate on the platform, so `www.shop.com` and `shop.com` are two public URLs wired to the same connection.

**`publicUrl()` says nothing about the graph's structure.** It builds an ordinary node whose edge to `target` sits where every edge sits, and Load reads it like any other. Core can build a node with its edge already set; nothing about that is specific to public URLs.

**On Prisma Cloud, a named hostname is a RoutingUrl record.** The platform models every custom hostname a service answers at as a **RoutingUrl**: a hostname mapped to a service, several per service. A `publicUrl()` with a named hostname lowers to one whose identity is the node's address, written as its `logicalId` ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)). The record exists from the first deploy that declares it, before DNS or ownership verification are done, and it survives the service being deleted, so a hostname's setup is never lost to a service being recreated. It receives traffic once its conditions hold: among them, that it is covered by a **domain ownership claim** the workspace holds. The record reports the TXT record that proves ownership; when the platform finds it in DNS it creates the claim, verified. Composer never creates a claim, because a claim belongs to the workspace and outlives any one project or environment. A `publicUrl()` with `publicUrl.prismaBuild()` lowers to nothing in the first step: the `prisma.build` hostname exists for every service regardless, and the node records that the service is public at it. In the second step it lowers to the platform's RoutingUrl for that hostname.

**A row that already exists is adopted, never duplicated.** When the lowering declares a RoutingUrl and no row on the Branch holds the node's `logicalId`, the upstream `Prisma.RoutingUrl` resource looks for a live row on the same service with the same hostname and no `logicalId`, writes the `logicalId` on it through the ordinary update route, and records it in Alchemy state. From then on the recorded identity rule applies: the row holding the node's `logicalId` is that node's row ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)). A row carrying a different `logicalId` is another node's and is never adopted. This is the adoption behaviour Alchemy resources have for infrastructure that pre-dates the program; it lives in the resource, not in Composer's core or on the platform, which only has to let an update set `logicalId`. It is what lets an app whose earlier deploys never knew about routing records take over the rows the platform backfilled for it, including, in the second step, its services' `prisma.build` rows. The platform side is in [composer-to-platform.md](../../../.drive/projects/public-urls/design/composer-to-platform.md), and the resource comes from the upstream Alchemy Prisma provider ([ADR-0048](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md)).

**Every service keeps the platform's hostname, so "no public URL" is a statement, not yet an enforcement.** Everything the platform routes is reachable from the internet, and services call each other over the platform's hostnames. A service with no `publicUrl()` is still reachable at its platform hostname, and the deploy output says so. Making that hostname opt-in is the platform's later step; when it lands, the author's code does not change.

**A service that needs its own hostname gets it through its input.** When the hostname is named in the code, the same `resolve()` value that feeds the public URL can be derived into the service's input. A hostname the platform gives is a deploy result, which `resolve()` cannot see; a service learns that one through `origin()`, which keeps meaning the platform's own origin ([ADR-0039](ADR-0039-a-compute-services-own-origin-is-a-target-resolved-property.md)). The framework keeps no list of a service's URLs.

## Consequences

- **A deploy never waits for DNS.** A named hostname whose ownership claim or DNS is unfinished deploys with its unmet conditions reported, and the service keeps answering at the platform's hostname.
- **Deploy output reports each public URL through the generic report entries.** The Prisma Cloud descriptor returns one `DeployedEntity` per public URL: the hostname, the first unmet condition (ownership claim, DNS, certificate), and, while any is unmet, every record the user still has to publish with its name, type and value, or the live address. The user is given everything needed to finish. Core learns nothing about the platform, Console or DNS.
- **Changing a hostname replaces it, unless that would take a serving hostname out of service.** The record keeps its identity and takes the new hostname; the new one serves once verified and set up. When the old hostname is serving and the new one cannot serve yet (its ownership is not verified or its DNS does not point at the platform), the deploy fails before changing anything, names both hostnames, and says which records to publish first. Removing the public URL, or switching it to `publicUrl.prismaBuild()`, is an explicit choice and goes through (amended 2026-10-29, with Will).
- **A hostname serves one public URL on the whole platform.** Several records may name a hostname, but only one is registered with the routing layer at a time. A preview whose code names production's hostname deploys, and its record reports that the hostname is in use; production is unaffected.
- **Removing a public URL removes its record**, like removing any other node. Asking before an unintended removal is the general concern of not losing data, not something specific to public URLs.
- **`prisma dev` runs the same topology.** The local target gives the public URL a stand-in that binds nothing, through the existing local-target mechanism ([ADR-0041](ADR-0041-local-dev-runs-the-deploy-pipeline-against-local-providers.md)). A named hostname is ignored locally, with one warning per public URL saying so.
- **Routing by path is not part of this.** A public URL takes a hostname. If paths come later, an author declares more public URLs sharing a hostname; a router is never something users declare.
- **Building a hostname from the environment's name is the author's job.** `resolve()` is a general mechanism and knows nothing about URLs. An environment name is not always a valid DNS label (it may contain `_` or exceed 63 characters), so an author deriving `<environment>.preview.shop.com` writes or imports a plain helper that makes a label of it.

## Alternatives considered

- **Hostnames in the Prisma Cloud extension's options in `prisma.config.ts`, keyed by environment and service address.** Rejected: service configuration kept away from the service, naming it by a string nothing keeps in sync with the graph, and application values in a file that only names extensions and the state store ([ADR-0003](ADR-0003-deploy-derives-everything-from-the-root-node.md)).
- **The service depends on its domain** (`webService({ domain })`). Rejected: the dependency points from the application to its caller, and every hostname change edits the service.
- **A hostname option on `compute()`.** Rejected: a reusable service would carry one environment's hostname, and every copy would claim it.
- **Exposing the public URL from its module.** Rejected: exposed connections are for consumers inside the graph, and a public URL has none.
- **`origin()` returns the custom hostname.** Rejected: it reverses the service-origin decision and needs a rule for several URLs on one service.
- **One public URL with several hostnames.** Rejected: each hostname has its own ownership claim, state and certificate; two nodes say so plainly.
- **A Composer-owned domain resource.** Rejected: Prisma Cloud resources come from the upstream Alchemy provider, which we extend.
- **Other names.** "Ingress" (Kubernetes vocabulary; no hosting platform uses it), "endpoint" (AWS vocabulary, and what an API offers), "hostname" (wrong once paths exist), "public address" (collides with a node's address), "custom domain" (names only one of the two cases). Users see "domain" and "URL" everywhere; "public URL" fits both cases.

## Related

- [ADR-0020](ADR-0020-scheduled-work-is-a-driver-not-a-resource.md): the driver shape this follows.
- [ADR-0016](ADR-0016-a-module-has-the-same-boundary-as-a-service.md) and [module-composition.md](../10-domains/module-composition.md): exposed connections and forwarding.
- [ADR-0054](ADR-0054-raw-http-is-the-untyped-tier-of-service-connections.md): `rawHttpContract`, the connection type a public URL is wired to.
- [ADR-0039](ADR-0039-a-compute-services-own-origin-is-a-target-resolved-property.md): what `origin()` means.
- [ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md): `resolve()` and per-environment values.
- [composer-to-platform.md](../../../.drive/projects/public-urls/design/composer-to-platform.md): the Prisma Cloud side.
