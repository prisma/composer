# ADR-0060: Traffic from the internet reaches a service only through a public URL the author declares

Amended by [ADR-0063](ADR-0063-a-node-depends-on-an-interface-or-exposes-one.md): in that record's words, a public URL depends on the service's exposed HTTP interface and exposes nothing.

Amended 2026-10-29: the public URL node is a **resource** by kind, because a provider manages its lifecycle (a RoutingUrl), and a **driver** by role, because it depends on what it sends traffic to and nothing calls it. The scheduled-work decision ([ADR-0020](ADR-0020-scheduled-work-is-a-driver-not-a-resource.md)) contrasted a driver with a resource a consumer loads; it does not rule out a driver whose lifecycle is managed. Core builds "a node with its edge already set" by letting a resource declare dependency slots and wire them at construction, `resource({ inputs, deps })`, where `deps` names the producer wired into each slot as it does at `provision()`, and carry plain-data `props` (where `url` lives) that Load's second pass resolves. This amends the resource decision ([ADR-0013](ADR-0013-resources-are-provisioned-by-modules-deps-are-declarations.md)), which modelled a resource as a producer only, with no dependency slots of its own. The mechanism is specified in the public-URLs project's slice C1.

Amended 2026-11-02: the identity parameter is `id`, not `name`. Readers think of a URL by its hostname, so a separate `name` on it reads as a label, but the hostname cannot be the URL's identity (see below). The parameter's only job is the node's stable identity: it is the node's default provision ID, so it sets the address and the `logicalId`, and changing it destroys and recreates the URL. `name` reads like a label that is safe to change; `id` says what it is. Two alternatives were rejected. Taking the identity from the URL fails because two public URLs can share a target or swap hostnames, and changing a hostname would recreate the node. Taking the identity from the target, with an optional `id`, is more complicated, and adding an `id` later to a URL that serves traffic would destroy and recreate it. Other node types keep `name` for now; renaming them is recorded as a follow-up in [`.drive/deferred.md`](../../../.drive/deferred.md).

Amended by [ADR-0071](ADR-0071-composer-owns-its-prisma-cloud-resources.md): Composer now owns its Prisma Cloud resources, so `Prisma.RoutingUrl` will be added to its copy instead of coming from Alchemy. What the resource does is unchanged. The reason given below for rejecting "A Composer-owned domain resource" no longer applies.

Amended 2026-12-15, with the public-URLs project's P2 step: a named hostname now lowers to `Prisma.RoutingUrl`, and the deploy asks the platform to create the hostname's domain ownership (`createDomainOwnership: true`). The platform creates an `unverified` domain ownership for the exact hostname when none covers it, so a deploy made before DNS exists already gets the TXT record to publish. A domain ownership belongs to the workspace, so Composer never records one in its deploy state and never deletes one, and destroying an environment leaves it. Each hostname a deploy declares therefore leaves a domain ownership row in the workspace, including a hostname a later deploy renames or removes. The hostname goes live once its records are published and Check is pressed once on its page in the Prisma Console. The sentence that a preview naming production's hostname leaves production unaffected is corrected below. The passages this changes are marked "(amended 2026-12-15)".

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

**Two strategies, no implicit default.** `publicUrl.hostname(…)` and `publicUrl.prismaBuild()` are both requests the author makes. What is ruled out is omission: there is no "leave it out and see what happens". A preview environment whose `resolve()` returns `publicUrl.prismaBuild()` is reachable at the platform's hostname with no configuration and no domain ownership; one that names a hostname is reachable once that hostname is verified and set up.

**One hostname per public URL.** Each hostname has its own setup state and certificate on the platform, and needs a domain ownership that covers it, so `www.shop.com` and `shop.com` are two public URLs wired to the same connection.

**`publicUrl()` says nothing about the graph's structure.** It builds an ordinary node whose edge to `target` sits where every edge sits, and Load reads it like any other. Core can build a node with its edge already set; nothing about that is specific to public URLs.

**On Prisma Cloud, a named hostname is a RoutingUrl record.** The platform models every custom hostname a service answers at as a **RoutingUrl**: a hostname mapped to a service, several per service. A `publicUrl()` with a named hostname lowers to one whose identity is the node's address, written as its `logicalId` ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)). The record exists from the first deploy that declares it, before DNS or ownership verification are done, and it survives the service being deleted, so a hostname's setup is never lost to a service being recreated. It receives traffic once its conditions hold: among them, that it is covered by a verified **domain ownership** the workspace holds. The deploy asks the platform to create an `unverified` domain ownership for the exact hostname when none covers it, and the record reports the TXT record that proves ownership. Once the TXT record and the CNAME are published, pressing Check once on the record's page in the Prisma Console makes the platform look them up; the domain ownership becomes verified and the hostname goes live. Composer never records a domain ownership in its state and never deletes one, because it belongs to the workspace and outlives any one project or environment (amended 2026-12-15). A `publicUrl()` with `publicUrl.prismaBuild()` lowers to nothing in the first step: the `prisma.build` hostname exists for every service regardless, and the node records that the service is public at it. In the second step it lowers to the platform's RoutingUrl for that hostname.

**A row that already exists is adopted, never duplicated.** When the lowering declares a RoutingUrl and no row on the Branch holds the node's `logicalId`, the `Prisma.RoutingUrl` resource looks for a live row on the same service with the same hostname and no `logicalId`, writes the `logicalId` on it through the ordinary update route, and records it in Alchemy state. From then on the recorded identity rule applies: the row holding the node's `logicalId` is that node's row ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)). A row carrying a different `logicalId` is another node's and is never adopted. This is the adoption behaviour Alchemy resources have for infrastructure that pre-dates the program; it lives in the resource, not in Composer's core or on the platform, which only has to let an update set `logicalId`. It is what lets an app whose earlier deploys never knew about routing records take over the rows the platform backfilled for it, including, in the second step, its services' `prisma.build` rows. An app deployed when a named hostname lowered to `Prisma.CustomDomain` moves this way: in its next deploy the RoutingUrl takes over the custom domain's backfilled row, and the custom domain's delete, which Alchemy runs after every create and update, sends nothing to the platform because a RoutingUrl with a `logicalId` now holds the hostname. That deploy must not also change the public URL's hostname or service: the deploy refuses it before changing anything, and says to deploy once unchanged first (amended 2026-12-15). The platform side is in [composer-to-platform.md](../../../.drive/projects/public-urls/design/composer-to-platform.md). The resource is in Composer's own copy of the Prisma Cloud resources, taken from alchemy-run/alchemy#3529 ([ADR-0071](ADR-0071-composer-owns-its-prisma-cloud-resources.md)).

**Every service keeps the platform's hostname, so "no public URL" is a statement, not yet an enforcement.** Everything the platform routes is reachable from the internet, and services call each other over the platform's hostnames. A service with no `publicUrl()` is still reachable at its platform hostname, and the deploy output says so. Making that hostname opt-in is the platform's later step; when it lands, the author's code does not change.

**A service that needs its own hostname gets it through its input.** When the hostname is named in the code, the same `resolve()` value that feeds the public URL can be derived into the service's input. A hostname the platform gives is a deploy result, which `resolve()` cannot see; a service learns that one through `origin()`, which keeps meaning the platform's own origin ([ADR-0039](ADR-0039-a-compute-services-own-origin-is-a-target-resolved-property.md)). The framework keeps no list of a service's URLs.

## Consequences

- **A deploy never waits for DNS.** A named hostname whose domain ownership or DNS is unfinished deploys with its unmet conditions reported, and the service keeps answering at the platform's hostname. The hostname goes live once its records are published and Check is pressed once on its page in the Prisma Console; no further deploy is needed (amended 2026-12-15).
- **Deploy output reports each public URL through the generic report entries.** The Prisma Cloud descriptor returns one `DeployedEntity` per public URL. Its `url` is the live address, present only once the hostname is active. Its `details` hold the hostname, the status, the first unmet condition (domain ownership, DNS, certificate), the page to press Check on, and every record the user still has to publish with its type, name and value. The `prisma` CLI's deploy command prints one message per pending public URL with those records and the page, and `prisma deploy list` shows each public URL's hostname and RoutingUrl. The user is given everything needed to finish. Core learns nothing about the platform, Console or DNS: the message is written by the published CLI package `@prisma/composer-cli`, which already reads Prisma Cloud for `deploy list`, and it reads only public URL entities. The values are those of the last change the deploy applied: a redeploy that changes nothing does not read the record again, so the report can say `pending` for a hostname that has since gone live, while its page in the Console shows the current state (amended 2026-12-15).
- **Changing a hostname replaces it, unless that would take a serving hostname out of service.** The record keeps its identity and takes the new hostname; the new one serves once verified and set up. When the old hostname is serving and the new one cannot serve yet (its ownership is not verified or its DNS does not point at the platform), the deploy fails without changing the public URL, names both hostnames, and says which records to publish first. The check runs when the deploy applies the public URL, so other changes in the same deploy may already be made. Removing the public URL, or switching it to `publicUrl.prismaBuild()`, is an explicit choice and goes through (amended 2026-10-29, with Will, and 2026-12-16).
- **A hostname serves one public URL on the whole platform.** Several records may name a hostname, but only one is registered with the routing layer at a time. A preview whose code names production's hostname deploys, and its record reports that the hostname is in use. Production keeps serving only until it changes or removes that hostname: the platform then hands the hostname to another record that names it, and the preview's record can take it and serve the preview's code. So no environment other than production should name production's hostname (amended 2026-12-15).
- **Removing a public URL removes its record**, like removing any other node. Its domain ownership stays in the workspace. Asking before an unintended removal is the general concern of not losing data, not something specific to public URLs.
- **Every named hostname leaves a domain ownership in the workspace** (amended 2026-12-15). It appears on the workspace's Domains page, and only a workspace admin can delete it.
- **A hostname change of a serving public URL reads the workspace's domain ownerships** (amended 2026-12-15). The check that refuses a change to a hostname that cannot serve needs them, so a deploy with a token limited to one project cannot make that change. Creating a public URL, and every other change, works with such a token.
- **`prisma dev` runs the same topology.** The local target gives the public URL a stand-in that binds nothing, through the existing local-target mechanism ([ADR-0041](ADR-0041-local-dev-runs-the-deploy-pipeline-against-local-providers.md)). A named hostname is ignored locally, with one warning per public URL saying so.
- **Routing by path is not part of this.** A public URL takes a hostname. If paths come later, an author declares more public URLs sharing a hostname; a router is never something users declare.
- **Building a hostname from the environment's name is the author's job.** `resolve()` is a general mechanism and knows nothing about URLs. An environment name is not always a valid DNS label (it may contain `_` or exceed 63 characters), so an author deriving `<environment>.preview.shop.com` writes or imports a plain helper that makes a label of it.

## Alternatives considered

- **Hostnames in the Prisma Cloud extension's options in `prisma.config.ts`, keyed by environment and service address.** Rejected: service configuration kept away from the service, naming it by a string nothing keeps in sync with the graph, and application values in a file that only names extensions and the state store ([ADR-0003](ADR-0003-deploy-derives-everything-from-the-root-node.md)).
- **The service depends on its domain** (`webService({ domain })`). Rejected: the dependency points from the application to its caller, and every hostname change edits the service.
- **A hostname option on `compute()`.** Rejected: a reusable service would carry one environment's hostname, and every copy would claim it.
- **Exposing the public URL from its module.** Rejected: exposed connections are for consumers inside the graph, and a public URL has none.
- **`origin()` returns the custom hostname.** Rejected: it reverses the service-origin decision and needs a rule for several URLs on one service.
- **One public URL with several hostnames.** Rejected: each hostname has its own state and certificate, and needs a domain ownership that covers it; two nodes say so plainly.
- **A Composer-owned domain resource.** Rejected: Prisma Cloud resources come from the upstream Alchemy provider, which we extend.
- **Other names.** "Ingress" (Kubernetes vocabulary; no hosting platform uses it), "endpoint" (AWS vocabulary, and what an API offers), "hostname" (wrong once paths exist), "public address" (collides with a node's address), "custom domain" (names only one of the two cases). Users see "domain" and "URL" everywhere; "public URL" fits both cases.

## Related

- [ADR-0020](ADR-0020-scheduled-work-is-a-driver-not-a-resource.md): the driver shape this follows.
- [ADR-0016](ADR-0016-a-module-has-the-same-boundary-as-a-service.md) and [module-composition.md](../10-domains/module-composition.md): exposed connections and forwarding.
- [ADR-0054](ADR-0054-raw-http-is-the-untyped-tier-of-service-connections.md): `rawHttpContract`, the connection type a public URL is wired to.
- [ADR-0039](ADR-0039-a-compute-services-own-origin-is-a-target-resolved-property.md): what `origin()` means.
- [ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md): `resolve()` and per-environment values.
- [composer-to-platform.md](../../../.drive/projects/public-urls/design/composer-to-platform.md): the Prisma Cloud side.
