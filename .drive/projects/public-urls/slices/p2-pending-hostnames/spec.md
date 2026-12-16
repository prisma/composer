# P2 — pending hostnames: a named public URL lowers to `Prisma.RoutingUrl`

Repository: prisma/composer. Parent: [project spec](../../spec.md), [plan § P2](../../plan.md), design notes [7](../../design-notes.md), [8](../../design-notes.md), [12](../../design-notes.md) and [14](../../design-notes.md), ADR-0060, ADR-0057, ADR-0034. Upstream resource: `Prisma.RoutingUrl` from alchemy-run/alchemy#3529 ([U2 spec](../u2-routing-url-resource/spec.md)). Review of the first draft: [reviews/spec-review-1.md](reviews/spec-review-1.md).

Starts building when prisma/composer#513 merges. That pull request moves the Prisma Cloud resources Composer uses out of Alchemy's package and into Composer (`packages/1-prisma-cloud/0-lowering/prisma-provider`, ADR-0071), copied from `2.0.0-beta.87`. It leaves out the new resource for custom domains. Will, 2026-12-15: Composer no longer waits for Alchemy's releases, and pull requests to Alchemy become a courtesy. So P2 brings `Prisma.RoutingUrl` into Composer's copy itself, from alchemy-run/alchemy#3529, and does not wait for that pull request or an Alchemy release.

## At a glance

```ts
provision(publicUrl({ id: 'site', url: 'shop.com', target: web.http }));
```

```text
$ prisma deploy
…
shop.site  public-url  <routing url id>
  status               pending
  firstUnmetCondition  ownership
  TXT _prisma-verification.shop.com  prisma-verification=…
  CNAME shop.com                     <service>.<region>.prisma.build
  setupUrl             https://console.prisma.io/…
```

Before: the deploy fails until both records are published (P1, `Prisma.CustomDomain`).
After: the deploy succeeds and reports the hostname `pending` with every record still to publish. Once they are published, one press of Check on the `setupUrl` page makes it `active`, with no further deploy. The platform has no recorded plan to look up an unverified domain ownership or a refused CNAME on a schedule, so the Check press is part of the flow.

## Chosen design

**One `Prisma.RoutingUrl` per `publicUrl()` with a named hostname.** In `descriptors/public-url.ts`, the hostname strategy declares `Prisma.RoutingUrl(<address>, { app: service.serviceId, hostname, logicalId: <address>, createDomainOwnership: true })` in place of `Prisma.CustomDomain`. No `dns`: Composer does not publish DNS (design note 8). `prismaBuild()` is unchanged and declares nothing (P3 changes it).

**The Alchemy resource id is the node's address alone**, not address plus hostname as in P1. A hostname change is then an update of the same row, which lets the resource refuse a change that would take a serving hostname out of service (design note 12). The `logicalId` is the address too (ADR-0057).

**`createDomainOwnership: true`** (design note 7). The platform creates an `unverified` domain ownership for the exact hostname when none covers it, so a deploy before DNS gets a TXT record to publish. Composer never declares `Prisma.DomainOwnership`, never records a domain ownership in its state, and never deletes one.

**Moving from P1.** An app deployed with P1 has a `Prisma.CustomDomain` in its state, and the platform's backfill gave its custom domain a RoutingUrl row with no `logicalId`. On the first P2 deploy the RoutingUrl adopts that row (same service, same hostname, no `logicalId`) and writes the address as its `logicalId`, without changing the hostname. Alchemy deletes removed resources only after every create and update succeeds, and #3529's `CustomDomain` delete sends nothing when a RoutingUrl with a `logicalId` holds the hostname, so the hostname keeps serving. No code of Composer's own is needed for that path. Two cases need a check, below.

**The first P2 deploy must not also change the hostname or the target service.** Changing the hostname in that deploy would create a new row (a create runs no "can it serve" check) and then delete the old custom domain, taking a serving hostname out of service; design note 12 forbids that in every step. Changing the target service already failed under P1 (CustomDomain's diff refuses it) and would fail here with a confusing `RoutingUrlHostnameTaken`. So the deploy refuses, before applying anything, when a public URL's address has a P1 custom domain in state whose hostname or service differs from what the code now declares. The check lives in the Prisma Cloud target package, which owns public URLs and their resource ids, as a service the extension merges into the live providers (and a no-op for `prisma dev`); the descriptor requires it. It runs inside the stack program, after the deploy has taken its state lock and before plan and apply, not in the target-agnostic preflight, whose input carries no state (changed at code review 1). It finds the rows by the resource-id prefix `<address>.domain.` and compares the row's own fields (type `Prisma.CustomDomain`, `props.hostname`, `attr.appId`), not the id. The new service id is the `serviceId` of the target's App row in state, whose resource id is the target's address; a target with no App row yet counts as a change. The error names the address and the old and new values, and says to deploy once with the old values, then change them. `prisma dev` does not run the check: its stand-ins bind nothing, so a local change is harmless.

**`Prisma.CustomDomain`'s providers stay registered**, live and local. A state row whose type has no provider stops the deploy at plan time, and P1 state persists in deployed environments and in `prisma dev`'s local state until each has been deployed with P2. This also binds the plan's later step that removes `Prisma.CustomDomain` from Alchemy: see the plan.

**Deploy output, without core or framework tooling learning about DNS.** The descriptor returns one `DeployedEntity` per public URL, built whole from the RoutingUrl's attributes after apply (an `Output` of the entity). `id` is the RoutingUrl id. `url` is `https://<hostname>` only when the status is `active`; core's contract is that `url` is present only when the address is reachable. `details` (a string map) carries `status`, `firstUnmetCondition`, `setupUrl`, and one entry per record still to publish, keyed `<TYPE> <name>` with the value as its value. The records must reach the user without a layer below the Prisma Cloud target knowing what a record is, and without printing other entities' `details` (compute entities carry their whole input document there). The renderer therefore belongs in a package that already depends on the Prisma Cloud target: the public `composer-cli` package is the first candidate, and the plan grounds it in the code; a new member on a core or framework interface for this is out of bounds. The values are the resource's attributes as of the last change Alchemy applied: an unchanged redeploy does not read the row again, so the report can say `pending` for a hostname that has since gone live. The `setupUrl` page shows the current state, and the guide says so.

**A refused hostname change fails the deploy with the resource's error.** `Prisma.RoutingUrl` refuses to change a serving row's hostname to one that cannot serve, naming both hostnames and the records to publish. Composer does not repeat that check.

**`prisma deploy list`** shows each public URL's hostname and RoutingUrl id, found by its `logicalId` on the Branch. An app not yet deployed with P2 has rows with no `logicalId`; its public URLs show as not deployed until it is. The plan confirms the `@prisma/management-api-sdk` version has the Branch URLs route, or bumps it.

**Local target.** A stand-in for `Prisma.RoutingUrl` that binds nothing, next to the CustomDomain stand-in, so `prisma dev` keeps its one warning per named hostname.

**Recorded decisions amended in the same pull request** (design note 14). ADR-0060: the platform creates an `unverified` domain ownership at Composer's request; Composer never records or deletes one; each declared hostname leaves a domain ownership row in the workspace; the hostname goes live after its records are published and Check is pressed once; and a preview naming production's hostname leaves production unaffected only until production changes or removes that hostname, when the preview's row can take it (the sentence "production is unaffected" is corrected). ADR-0034: two consequences no longer hold as written, "zero-residue teardown" (domain ownership rows stay) and "everything a deploy touches is project-scoped" (a hostname change reads the workspace's domain ownerships). The deploying guide, `building-an-app.md` and the core-concepts skill describe the pending state, the records, Check, the stale report, and the limits below.

## Coherence rationale

One user-visible capability: a hostname declared before its DNS deploys and goes live without another deploy. The lowering, its report, the move from P1 with its check, the local stand-in and the amended decisions are parts of that one change and are reviewed together.

## Scope

In:
- `descriptors/public-url.ts` lowering and entity mapping; RoutingUrl provider registration beside CustomDomain's, live and local.
- The check for the first P2 deploy, in the Prisma Cloud lowering's deploy run.
- Printing a pending public URL's records, in a package that depends on the Prisma Cloud target; `deploy list`.
- `Prisma.RoutingUrl` and what it needs, copied from #3529 (`689f5ada`) into Composer's copy of the provider, kept as close to that source as the copy's rules ask so it can still go back to Alchemy as a patch; and #3529's change to `CustomDomain`'s delete, which the move from P1 relies on. `Prisma.DomainOwnership` and `Prisma.Website`'s changes are not copied: Composer uses neither.
- Builds on the separate upgrade to `alchemy` 2.0.0-beta.88, `effect` 4.2 and `@distilled.cloud/prisma` 1.0.0-rc.24 (rc.20 has the `/urls` routes but not the typed refusals or the `no_domain_ownership` state; rc.24 has both, under `unstable/management`, and needs `effect` 4.2).
- ADR-0060 and ADR-0034 amendments, the deploying guide, `building-an-app.md`, the core-concepts skill.
- The project plan rows for P2, written as they will stand once merged.

Deliberately out:
- Publishing DNS records from Composer (design note 8).
- `prismaBuild()` as a RoutingUrl (P3).
- Deploys with a project-scoped token changing a serving hostname ([deferred.md](../../deferred.md)).
- Removing `Prisma.CustomDomain` from Alchemy, and #6143 (later steps of the plan's order).

## Pre-investigated edge cases

| Case | What happens |
| --- | --- |
| A deploy with a token limited to one project changes a serving hostname | The resource's check reads the workspace's domain ownerships and is refused; the deploy fails without changing the public URL. Documented; deferred. |
| A preview names production's hostname | The platform saves the preview's row and reports the hostname in use; production keeps serving. If production later changes or removes that hostname, the platform syncs the other rows naming it, and the preview's row can take the hostname and serve the preview's code. That is the platform's model of one hostname, several rows; the guide warns against naming production's hostname in other environments. |
| More than 3 RoutingUrls on one service | The platform refuses the fourth; the deploy fails with `RoutingUrlQuotaExceeded` under the node's address. P3 adds one row per service. |
| A workspace starts more than 10 certificates an hour (for example preview CI) | The hostname stays `pending` with the limit in `customDomainSyncError`, and the platform continues when it resets. The guide says it. |
| Going back to a P1 Composer after a P2 deploy | CustomDomain refuses the existing domain without `--adopt`, and nothing is deleted. Fails safely; not handled further. |
| A P1 custom domain made outside the backfill and slice 4b | The RoutingUrl creates a new row and the CustomDomain delete removes the custom domain through the old route. Every custom domain was backfilled on 2026-11-17 and slice 4b records each new one, so this needs a custom domain made by neither. Not handled specially. |

## Done conditions

- A live deploy to a non-production environment, with a named hostname that has no DNS, succeeds and reports `pending`, the two records and `setupUrl`. After the records are published and Check is pressed once, the hostname is `active` with no further deploy.
- A live deploy of an app last deployed with P1, on a serving hostname, moves to `Prisma.RoutingUrl` with the hostname serving throughout and no custom domain delete sent. The same holds for `prisma dev` with P1 local state.
- A first P2 deploy that also changes the hostname or the service is refused before anything changes, and says to deploy once unchanged first.
- A hostname change from a serving hostname to one that cannot serve fails the deploy, names both hostnames, and leaves the old one serving.
- `prisma dev` with a named hostname warns once and runs.

## Open questions

None.

## References

- ADR-0060, ADR-0057, ADR-0034; the layering principle.
- Design notes 7, 8, 12, 13, 14; [deferred.md](../../deferred.md).
- `packages/1-prisma-cloud/1-extensions/target/src/descriptors/public-url.ts`, `public-url.ts`, `preflight.ts`, `resource-ids.ts`; `packages/1-prisma-cloud/0-lowering/lowering/src/providers.ts`, `deployed.ts`; `packages/1-prisma-cloud/0-lowering/local-target/src/custom-domain.ts`, `providers.ts`; `packages/0-framework/1-core/core/src/control/deploy.ts` (`DeployedEntity`).
- alchemy-run/alchemy#3529: `packages/prisma/src/RoutingUrl.ts`, `CustomDomain.ts` (its delete); Alchemy `Apply.ts` (deletes run last), `Plan.ts` (missing provider).
- pdp-control-plane `docs/compute/RoutingUrls.md`, `RoutingUrlLifecycle.md`.
