# P2 — dispatch plan

Spec: [spec.md](spec.md). Builds on the upgrade to `alchemy` 2.0.0-beta.88, `effect` 4.2 and `@distilled.cloud/prisma` 1.0.0-rc.24 (branch `sawyer-36/upgrade-alchemy-beta88`, its own pull request). P2's branch is `sawyer-36/p2-pending-hostnames`, stacked on that branch until it merges, and carries the project documents from `claude/public-hostnames-handover-ae1395`.

Every dispatch: Opus at medium effort; heavy commands through `lockf -t 3600 /Users/Shared/claude-shared/heavy-command.lock`; only touched test files plus scoped typecheck and lint, never a whole suite; the design is strong guidance, open to challenge with evidence.

## 1. `Prisma.RoutingUrl` in Composer's copy of the resources

- **Outcome:** `@internal/prisma-provider` exports `Prisma.RoutingUrl` and its provider, copied from alchemy-run/alchemy#3529 at `689f5ada` (`packages/prisma/src/RoutingUrl.ts` and the internal files it imports), kept close to that source per the package README; `CustomDomain`'s delete carries #3529's change (it sends nothing when a RoutingUrl with a `logicalId` holds the hostname). `Prisma.DomainOwnership` and `Prisma.Website` are not copied. The provider is registered in `@internal/lowering`'s `Providers`, with a local stand-in in `local-target` that binds nothing, next to CustomDomain's, which both stay.
- **Builds on:** the upgrade branch.
- **Hands to:** a resource the lowering can declare; `persisted-state.test.ts` lists RoutingUrl's type id and attributes; tests ported from #3529 that run without a live platform pass, and the CustomDomain delete's skip is covered.
- **Completed when:** the package's touched tests, typecheck and lint pass; `scripts/compare-prisma-provider.mjs` shows only marked, intended differences for the copied files.

## 2. A named public URL lowers to `Prisma.RoutingUrl`

- **Outcome:** `descriptors/public-url.ts` declares `Prisma.RoutingUrl(<address>, { app, hostname, logicalId: <address>, createDomainOwnership: true })`; its entity has `url` only when `active` and `details` with `status`, `firstUnmetCondition`, `setupUrl` and one `<TYPE> <name>` entry per record. The Prisma Cloud lowering's deploy run refuses, before applying, a first P2 deploy whose P1 custom domain row (prefix `<address>.domain.`) differs in hostname or service from what the code declares; not in `prisma dev`.
- **Builds on:** 1.
- **Hands to:** tests proving the move from P1 state adopts the row and sends no custom domain delete (live and local state), that a hostname or service change in that first deploy is refused with the spec's message, and that a hostname change on a serving row fails with the resource's error.
- **Completed when:** the target and lowering packages' touched tests, typecheck and lint pass.

## 3. The user sees the records to publish

- **Outcome:** a deploy prints, for each pending public URL, its status, first unmet condition, the records to publish and `setupUrl`, rendered in a package that already depends on the Prisma Cloud target (start from `9-public/composer-cli`); no core or framework interface gains a member for it, and other entities' `details` are not printed. `prisma deploy list` shows each public URL's hostname and RoutingUrl id, found by `logicalId`.
- **Builds on:** 2.
- **Hands to:** CLI tests for the printed output and `deploy list`.
- **Completed when:** the touched tests, typecheck, lint and the layering check (dependency-cruiser) pass.

## 4. Recorded decisions, guides and plan

- **Outcome:** ADR-0060 and ADR-0034 amended as the spec says; the deploying guide, `building-an-app.md` and the core-concepts skill describe the pending state, the records, Check, the stale report and the limits; `plan.md`'s P2 rows say merged.
- **Builds on:** 2 and 3 (describes what they built).
- **Completed when:** a fresh reader with only the guide can deploy a hostname before DNS and say what to do next.

After 4: `/drive-code-review` (both passes), fixes, then live QA against Prisma: a new hostname with no DNS, and an app deployed with Composer 0.43.0 whose hostname is serving, moved to this build.
