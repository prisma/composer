# Public URLs — plan

**Spec:** [spec.md](spec.md) · **Decisions:** ADR-0059 to ADR-0062, [composer-to-platform.md](design/composer-to-platform.md), pdp-control-plane ADR 015 and the data-plane consistency proposal · **Execution decisions:** [design-notes.md](design-notes.md) · **Platform plan:** `projects/routing-urls/plans/plan.md` in pdp-control-plane

Five increments, each something a user can do that they could not before, across four repositories. The API comes before the Console, because Composer and Alchemy are its users and the Console is a second client of the same interactors. New Console pages are built behind a feature flag and cut over at the end; the existing Console page keeps its appearance throughout while what it calls moves onto the new records. Will and this session drive all of it; the platform increments run in sessions this one starts in the platform clone, and the Console increment is Søren's. Will tracks the work outside Linear.

Already done or running: the upstream Alchemy fix that lets a custom domain attach on any Branch (merged); the environment decision record (prisma/composer#385, merged); the two slices that rename stage to environment, C2 and C3, in their own sessions; the structured verification record in the platform's 422 (prisma/pdp-control-plane#5834, deployed).

## Increment 1. An author declares in code which service is public, and at which hostname in each environment

**Done.** C1 merged in prisma/composer#396 and P1 in prisma/composer#400; both shipped in v0.36.0.

`publicUrl()` with a named hostname or `publicUrl.prismaBuild()`, and `resolve()` over the environment name so the hostname differs per environment. A named hostname still needs its DNS and ownership records in place before the deploy, as today.

- **C1. Values, `resolve()` and the second evaluation pass.** `resolve(deps, fn)` returning `Value<T>`, accepted wherever a `T` is; `fn` receives the dependencies' values as one tuple; dependencies are `environment.name` and other values. Values run dependency-first and a cycle is an error. After Load's first pass, `provision` is disabled, every value runs and is checked, and only the resolved graph reaches lowering. A resource may be constructed with its edge already set and with options. Builds on nothing; starts now.
- **P1. `publicUrl()` with both strategies.** `publicUrl({ id, url, target })`, a bare string as shorthand for a named hostname, an error when `url` is omitted. `prismaBuild()` lowers to nothing and reports the service's existing `*.prisma.build` URL. A named hostname lowers to `Prisma.CustomDomain`; a hostname whose DNS or verification record is missing fails the deploy with the upstream resource's error, which names the record once alchemy-run/alchemy#2698 is released; a change from a serving hostname to one that cannot serve fails and leaves the old one serving (design note 12). One `DeployedEntity` per public URL, reported under the node's address; the platform row gets the address as its `logicalId` only in P2. The local target's stand-in creates nothing and warns once. Builds on C1.
- **Demo:** the test app deploys with one public service on production and on a preview; the topology names only that service as public; `prisma dev` warns once and runs.

## Increment 2. A workspace proves it owns a domain through the API

**Done.** Platform slice 1 merged in prisma/pdp-control-plane#5838 and slice 2 in prisma/pdp-control-plane#5847.

- **Platform slice 1.** The `DomainOwnership` record, its repository, the create and delete interactors, and the `domain-ownerships` routes.
- **Platform slice 2.** DomainOwnership on the platform's spec-and-status pattern. A domain ownership can be created before its TXT record exists. It is `unverified`, and the response carries the record to publish. One sync interactor, `syncDomainOwnership`, looks up DNS and marks it verified once the record is found. A failed lookup is retried from the shared data-plane sync queue, which this slice builds for every later kind of row. Alchemy can publish the record through its DNS adapter and create the domain ownership the day it ships.
- **Demo:** create a domain ownership for `shop.com` with no record and get it back unverified with the record to publish; publish it, press check and see it verified; the same for `*.preview.shop.com`.

## Increment 3. A Composer author declares a hostname before DNS, and it goes live on its own

**Merged; ships with the next Composer release.** P2 merged in prisma/composer#518. Status of the parts, as of P2's merge:
- **The platform side is done.** Slices 3 to 7d are merged and in production, including the backfill of existing custom domains (2026-11-17, 248 RoutingUrls), hostnames following promote and rollback (slice 5), today's Console page and routes on RoutingUrls (slice 6), `error.code` on refusals (6c), `createDomainOwnership` only when asked and the `no_domain_ownership` state (6h, prisma/pdp-control-plane#6153), and the Console's full hostname and domain ownership pages (7).
- **The apex fix is in.** `RoutingUrls.md` now says an apex uses ALIAS, ANAME or a flattened CNAME.
- **U2's Distilled half has merged:** alchemy-run/distilled#1348 and #1508 (2026-11-26).
- **U2's Alchemy half, alchemy-run/alchemy#3529, is ready for review** at `689f5ada` since 2026-11-30. No maintainer has reviewed it and its CI has not run, because a maintainer must approve runs from a fork. Alchemy released `2.0.0-beta.88` on 2026-12-03 without it. Composer no longer waits for it: P2 copied `Prisma.RoutingUrl` from it into Composer's own copy of the resources, and Composer pins `beta.88`.
- **P2 is merged** in prisma/composer#518. A named hostname lowers to `Prisma.RoutingUrl`; the deploy prints a warning per pending public URL with its records and Check page; `prisma deploy list` shows each public URL's RoutingUrl; ADR-0060, ADR-0034 and ADR-0071 are amended, and the guides describe the pending state and the limits. The live check against Prisma passed on 2026-12-16: a new hostname with no DNS deployed pending; an app deployed with 0.43.0 moved with its hostname answering every probe; a first deploy that also changed the hostname or target was refused before anything was applied; and a change from a serving hostname to one that could not serve was refused while the old one kept serving. With its records already published, a new hostname went live within about 30 seconds with no Check, so the Check step itself was not exercised. The live check found two wrong messages, fixed in prisma/composer#520 (merged 2026-12-16): the first-deploy refusal named services by platform ID, and the docs said a refused hostname change fails before changing anything. Release 0.44.0 was cut before P2, so it is the last release with the old hostname setup.

- **Platform slice 3. Hostnames through the API.** Create, check, update and delete a hostname for a service through the Management API, before its DNS exists. A hostname is pending until every condition is met, and active once a covering domain ownership is verified and Foundry has registered the custom domain and issued its certificate. Nothing is sent to Foundry for a pending hostname whose domain ownership is not verified. Create and update take `createDomainOwnership`, default `true`: the route also creates an `unverified` domain ownership for the exact hostname when no verified one covers it. Alchemy's `Prisma.RoutingUrl` always sends it and defaults it to `false`, so Composer's lowering passes `createDomainOwnership: true`. A deploy before DNS then gets the domain ownership with its hostname; the domain ownership belongs to the workspace, and Composer neither records nor deletes it. Check never creates anything. Ownership is met under a `verified` domain ownership, or, for a hostname that is already active, under an `expiring` one; becoming active needs `verified`. When no covering domain ownership keeps the hostname serving any more, it goes back to pending and its custom domain is removed. `syncRoutingUrl` runs on the sync queue slice 2 built. prisma/pdp-control-plane#5889 merged and deployed on 2026-11-06 before the slice: domain ownership statuses are now `unverified`, `verified` and `expiring`, and the API carries `expiresAt`. A verified domain ownership whose TXT record a lookup no longer finds becomes `expiring` for 30 days. Its active hostnames keep serving, but no new hostname starts serving under it. If the record is found again it becomes `verified`; if it is still missing at the first lookup at or after `expiresAt`, it becomes `unverified` and its hostnames stop. A lookup that finds another workspace's value makes it `unverified` at once. The slice is in progress on the branch `feat/routing-urls-through-the-api`, which folds in #5868 and #5870. The rest of what this increment used to hold moves to later platform slices: existing custom domains onto RoutingUrls, with the backfill, the expiry email, the daily recheck of expiring domain ownerships and the "stopped serving" email (slice 4); hostnames following the live deployment (slice 5); today's Console page and routes reading RoutingUrls (slice 6); the alerts and runbook (slice 9). In slice 4, a custom domain attached before the TXT check shipped on 24 October 2026 gets an already-active RoutingUrl and, unless a verified domain ownership covers it, an `expiring` domain ownership with `expiresAt` 30 days after the backfill. It keeps serving while the workspace publishes the TXT record.
- **U2. The Alchemy RoutingUrl resource.** Create with no DNS, read conditions and the records to publish, update hostname or service, delete; found by `logicalId`; adopts a live row on the same service with the same hostname and no `logicalId` by writing the `logicalId` on it; refuses to change the hostname of a row that is serving to one that cannot serve yet, naming both hostnames and the records to publish, unless the platform refuses that update itself (design note 12). Written to Alchemy's own testing conventions with live credentials confirmed before dispatch, and released. Builds on platform slice 3 deployed.
- **P2. Pending hostnames.** A named hostname lowers to `Prisma.RoutingUrl` with `createDomainOwnership: true`, under the node's address as both Alchemy resource id and `logicalId`. A deploy declaring a hostname nobody has set up yet succeeds and reports its status, first unmet condition, the records to publish and the Console page to press Check on. The first deploy after P1 adopts the backfilled row and #3529's `CustomDomain` delete leaves the hostname serving; that deploy is refused if it also changes the hostname or the service. `Prisma.CustomDomain`'s providers stay registered. A change from a serving hostname to one that cannot serve fails (design note 12). ADR-0060 and ADR-0034 are amended. Spec: [slices/p2-pending-hostnames/spec.md](slices/p2-pending-hostnames/spec.md). Builds on P1 and U2.
- **Demo:** the spec's example app deploys production before `shop.com`'s DNS exists and succeeds; the author publishes the two records printed by the deploy; the hostname goes active with no further deploy and no Console.

## Increment 4. A Console user proves a domain and manages hostnames, behind a feature flag, then the old page goes

**Done on the platform, except retiring the old routes.** Platform slice 7 (prisma/pdp-control-plane#6178) is in production since 2026-11-27 with no experimental feature: a page per Branch and per service, add, edit, Check and delete, and the workspace's domain ownerships. The old routes' deprecation (platform slice 6d) and removal (slice 11) follow the order in "When the deprecation of the old routes can merge" below.

The platform's slice 7, owned by Søren from the platform's Console brief: the Domains page in workspace settings and the service page's hostname section, built in Storybook from the start and wired to the domain ownership and hostname interactors after platform slice 6; then the cutover that removes the existing domains page and deprecates the old routes.

- **Demo:** prove `shop.com` from the Domains page and watch it appear once the record is found; add a hostname on the service page before DNS, see the records to publish, and watch it go active after one press of check.

## Increment 5. A service nobody declared public has no public hostname

- **Platform slice 8.** The `prisma.build` endpoint becomes a RoutingUrl a service can lack, with the backfill of existing endpoints into rows with no `logicalId`.
- **P3. `publicUrl.prismaBuild()` lowers to that RoutingUrl**, and U2's adoption takes over the row the backfill made for an existing service. The deploy output names every service that has no public URL, saying whether it is still reachable at its platform hostname (ADR-0060 asks for this; P1 left it out because until P3 every service is reachable and the message would change). Specified against [step-two-migration-scenarios.md](design/step-two-migration-scenarios.md) once increment 3 has landed.
- **Demo:** a new service with no `publicUrl()` answers on no hostname; an existing app's services keep their addresses through the upgrade; every migration scenario holds against a real Branch.

## Enablers, not increments

- The consistency proposal as a decision record in the platform repository (the platform's slice 0, merged).
- The requests to the Metal team: creates that take the control plane's id or an idempotency key, and list routes. Will opens the conversation; the design does not wait for them.

## Later, recorded in `.drive/deferred.md` and the platform plan

- The platform rechecking unverified domain ownerships on a schedule, so the user can close the Domains page.
- Composer publishing a hostname's records through a DNS adapter.
- A third kind of object on the consistency mechanism.
- After this project: rename `name` to `id` on every node with an identity, with an ADR superseding ADR-0006's reasoning. `publicUrl()` takes `id` from the start.

## Order

| Work | Who | Starts when |
| --- | --- | --- |
| C1, P1, platform slices 0 to 7d | done | merged and in production |
| platform slice 9 (alerts and runbook) | the platform session | planned |
| U2: alchemy-run/distilled#1348 and #1508 | done | merged 2026-11-26 |
| U2: alchemy-run/alchemy#3529 | a maintainer reviews and merges; Will asked Sam Goodwin to merge it on 2026-12-15 | ready for review since 2026-11-30. A courtesy since 2026-12-15: Composer no longer waits for it |
| Composer owns its Prisma Cloud resources (prisma/composer#513, ADR-0071) | done | merged 2026-12-15 |
| Composer moves to `alchemy` 2.0.0-beta.88, `effect` 4.2 and `@distilled.cloud/prisma` 1.0.0-rc.24 | done | merged no later than P2, which needs rc.24's typed RoutingUrl refusals and `no_domain_ownership` state |
| platform slice 8's API half (`prisma.build` as a RoutingUrl) | the platform session | can start any time; not scheduled |
| P2 | done | merged in prisma/composer#518; ships with the next Composer release |
| platform slice 10 (public docs) | the platform session | planned |
| P3 | not assigned | platform slice 8's API half has shipped |
| Mark the old custom domain routes deprecated in the platform's spec (the draft prisma/pdp-control-plane#6143) | Will says when it merges | the Alchemy providers no longer call those routes; see below |

### When the deprecation of the old routes can merge

Will, 2026-11-24: "once the Alchemy providers have been migrated off the deprecated control plane routes, we need to merge https://github.com/prisma/pdp-control-plane/pull/6143 to deprecate those routes. But Distilled will omit routes marked deprecated _immediately_."

Distilled's Prisma converter skips every operation the spec marks deprecated (`packages/prisma/scripts/convert.ts` on Distilled's `main`, checked 2026-11-24). So the next time Distilled's Prisma package is generated from a spec that has the marking, `getServiceDomains`, `createServiceDomain`, `getDomain`, `deleteDomain` and `createDomainRetry` disappear from it. In alchemy-run/alchemy#3529, `Prisma.CustomDomain` imports those five from Distilled, so from the day that pull request merges until `Prisma.CustomDomain` is deleted, the marking would break Alchemy's build at its next Distilled update. Therefore:

Changed 2026-12-15: Composer now owns its copy of the Prisma Cloud resources (prisma/composer#513), so steps 1 and 3 no longer hold Composer back. Composer's own condition for step 4 is that P2 is released. Its copy of `Prisma.CustomDomain`, kept for P1 state, makes its own HTTP requests and imports from Distilled only `getServiceUrls`, which is not deprecated (ADR-0071), so Distilled dropping the deprecated operations does not affect it; once the platform removes the routes, its delete must not depend on them, which #3529's change to that delete (copied in P2) gives for every app that has moved. Steps 1 and 3 remain what Alchemy's own users need before the routes are removed; per Will's decision of 2026-11-20, callers on old client versions are not waited for.

1. alchemy-run/distilled#1348 (merged 2026-11-26) and alchemy-run/distilled#1508 (merged 2026-11-26) are done. alchemy-run/alchemy#3529 merges, and Alchemy releases. A session in an Alchemy checkout brought #3529 in line with Alchemy's conventions (see the skill `upstream-alchemy-distilled`). It has been ready for review since 2026-11-30, at tip `689f5ada`. No pin commit is needed, because Alchemy's `main` already pins a Distilled commit that includes #1508. It waits on a maintainer to approve the fork's CI run and to review it.
2. Composer lowers a named hostname to `Prisma.RoutingUrl` (P2, merged in prisma/composer#518) and releases.
3. A second Alchemy pull request deletes `Prisma.CustomDomain` and the five old operations of Alchemy's own client. After it, nothing in Alchemy calls the old routes. Before Composer moves to that Alchemy release, it needs a provider for `Prisma.CustomDomain` rows still in deployed or local state from P1, because Alchemy stops a deploy whose state holds a type with no provider; for example a Composer-side provider whose delete only drops the row from state. Decide it when that step starts (P2 review, 2026-12-04).
4. prisma/pdp-control-plane#6143 merges, with its removal date reset as its description says. Its own description also waits for a `prisma` CLI release that contains prisma/prisma-cli#400; that is met, since `8.0.0-rc.35` (2026-11-23) contains it and npm `latest` is later.
5. The platform removes the routes on that date.

## Close-out

- [ ] Verify every Project DoD condition in [spec.md](spec.md).
- [ ] Move what is long-lived from `design/` into `docs/design/`, and confirm nothing else in this folder is still needed.
- [ ] Remove references to `.drive/projects/public-urls/` elsewhere in the repo.
- [ ] Delete `.drive/projects/public-urls/`.
