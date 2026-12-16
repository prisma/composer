# Public URLs — design notes

The design itself is in the ADRs (0059 to 0062, pdp-control-plane ADR 015) and `.drive/projects/public-urls/design/composer-to-platform.md`. These notes record only the execution decisions from the discussion with Will on 2026-10-27 that the ADRs don't carry.

## 1. Day one, a named hostname may fail the deploy

Until the PDP RoutingUrl record and the Alchemy resource over it exist, `publicUrl.hostname()` lowers to `Prisma.CustomDomain`, which calls Foundry's `registerDomain` at once and is refused when the hostname's CNAME isn't in place. So on day one a hostname without DNS fails the deploy, naming the hostname and the DNS step.

**Why.** It lets `publicUrl()` ship on Composer's timeline and gives authors the model (which service is public, at which URL per environment) now. The failure is the same one a custom domain gives today, so nothing gets worse. When the record lands, `hostname()` switches resource with no change to authored code.

**Rejected.** Waiting for the PDP record before shipping `publicUrl()` at all: it serialises the whole project behind the longest slice. Retrying in the deploy until DNS appears: it hides a user action behind a spinner.

## 2. Lift the upstream default-Branch rule first, and wait for its release

`Prisma.CustomDomain` refuses unless the app is on the Project's default Branch (`ensureDefaultBranchApp`). PDP doesn't enforce that, so the check only blocks named hostnames on staging and preview environments. It goes first, in upstream Alchemy. `publicUrl()` waits for the Alchemy release that carries it; the check is patched out under `patches/` only if the release stalls.

**Why.** The provider is ours to change, the change is a deletion, and a pin bump is cleaner than carrying a patch.

## 3. A prisma.build URL creates nothing on the platform in step one

In step one, `publicUrl.prismaBuild()` reports the service's existing `*.prisma.build` endpoint and creates no record. In step two (P3) it lowers to the platform's `prisma.build` RoutingUrl.

**Why.** Every service already has that hostname. Settled on 2026-10-28: the first platform step covers custom hostnames only; making the platform's hostname an opt-in RoutingUrl is step two, with its scenarios in [step-two-migration-scenarios.md](../../../.drive/projects/public-urls/design/step-two-migration-scenarios.md). Old Composer versions cannot describe routing records in their deploy state, so both steps rely on the Alchemy resource adopting a row it never created, by service and hostname; step two applies it to every service's `prisma.build` row at once, which is why it follows.

## 4. Module `input` and config adapters are a follow-on project

The spike on typed per-key input references, `module()` taking `input`, `resolve()` over inputs and the `config` adapters with `dotenv()` are recorded in ADR-0061 and ADR-0062 but are not part of this project. This project ships `resolve()` over `environment.name` and other resolved values only; input references come with that project.

**Why.** They serve a different purpose (how a module is configured), none of the public-URL scenarios needs them, and Will put config adapters off the critical path. Keeping them here would make eleven slices of a project whose own purpose needs eight.

## 5. Who does what

Will and the orchestrating agent designed the platform records (D1) together on 2026-10-27; their implementation goes to the control-plane team under another agent, with `projects/routing-urls/` in pdp-control-plane as the brief. U1 and C2 run in sessions this one started. The remaining slices are dispatched, each in its own session, following the Drive process. Will tracks the work outside Linear.

## 6. Prisma now requires an ownership TXT record before registering a hostname

Since prisma/pdp-control-plane#5785 (2026-10-24), `POST /v1/apps/{appId}/domains` refuses with 422 `domain-ownership-required` unless `_prisma-verification.<hostname>` carries the workspace's value. Composer never publishes DNS, so for Composer this is one more record the author publishes, the ownership proof ADR-0060 already describes. P1's "DNS not ready" error and its live check must cover this record as well as the CNAME. Alchemy's website functions and its live custom-domain test don't publish it; Will handed that to the provider's maintainers on 2026-10-27. It does not block U1.

## 7. A deploy prints the records to publish; the platform turns a published record into the claim

Settled 2026-10-29. For a pending hostname the deploy output prints every record the user still has to publish, the ownership TXT record and the CNAME, with name, type and value, not a Console link. On the platform, a RoutingUrl carries the TXT record among its conditions and creates nothing else; when the platform finds the record in DNS it creates the workspace's domain ownership claim, verified. No unverified domain ownership exists: the Console's Domains page shows the record and asks the platform once a minute until the domain ownership is created, and a wildcard domain ownership is created only that way (settled later the same day).

**Changed on the platform since.** From platform slice 2, a domain ownership exists before its record does. It is created `unverified` with the record to publish, and a lookup that finds the record makes it `verified`; the Domains page no longer asks once a minute. Since 2026-11-06 a verified one whose record is no longer found becomes `expiring` for 30 days: its active hostnames keep serving, and then it becomes `unverified` and they stop, unless the record comes back. A lookup that finds another workspace's value makes it `unverified` at once. The platform's RoutingUrl create and update can create an unverified domain ownership for the exact hostname; that is on by default, and Composer leaves it on. The sentences above about the platform creating the domain ownership on verification, and about no unverified one existing, no longer hold.

**Settled 2026-11-06.** The platform route that creates the RoutingUrl also creates the domain ownership, and Composer relies on it: it leaves `createDomainOwnership` at `true`. The domain ownership is the workspace's, so Composer does not record it in its deploy state and never deletes it, and destroying an environment leaves it in place. Any caller allowed to create or update the RoutingUrl gets the domain ownership, project-scoped tokens included, so a Composer deploy with a project token gets it too: it only adds to the workspace's domain ownerships and never changes or removes one (Will, 2026-11-06). This reverses the rejection below of a claim created as a side effect; that rejection assumed the platform would create the claim on verification, which it no longer does, so without the side effect nothing would create the claim for a hostname declared before DNS.

**Why.** A claim belongs to the workspace and outlives any one project or environment, so Composer cannot own one: a destroy of a preview would delete production's proof. Having the platform create the claim on verification gives the deploy-first flow with no second resource and no side effect on create. The pattern matches Cloudflare's custom hostnames and AWS Certificate Manager, which return the validation record from the create and track it on the hostname.

**Rejected.** The RoutingUrl creating an unverified claim as a side effect: it leaves a claim row for every hostname ever declared and creates a resource outside the request's own. Composer creating the claim: it would own something it must not delete.

## 8. Publishing DNS through an adapter is a follow-on, and the foundation is laid now

Settled 2026-10-29. Composer does not publish DNS in this project. The records to publish are exposed twice so that a later feature can: as outputs of the Alchemy RoutingUrl resource, and in the `DeployedEntity` the deploy reports. A follow-on project adds an option on the Prisma Cloud extension naming a DNS provider, lowered to the same Alchemy DNS adapter Alchemy's own sites use, so a hostname on a provider Composer can drive needs no manual step. ADR-0060's statement that Composer never publishes DNS is amended when that lands.

## 9. The thing `resolve()` returns is a value

Settled 2026-10-29. A **value** is an opaque handle in a module body for something that has a real value once the graph is fully evaluated. The body can pass it where a value of its type is accepted and nothing else. A value is **provided or computed**: `environment.name` is provided; `resolve(dependencies, fn)` returns one computed from others. A value is **deploy-time or runtime**: a deploy-time value holds its real value by the end of Load; a runtime value is known only on the deployment system, and its deploy-time form is a pointer to it. The type is `Value<T>`, in place of ADR-0062's `ResolvedValue<T>`.

**Why.** Gradle's `Provider<T>`, Pulumi's `Output<T>` and CDK's `Token` each use one type for a handle whose real value comes later, supplied or derived; nothing that consumes one cares which. "Lazy" was rejected because evaluation on demand is not the point; the point is that the value depends on a calculation over its inputs. Two public types, one for computed values and one for references, were rejected because the distinction is where Load gets the real value, which the body never sees. The data a value stands for is its real value.

## 10. `envParam()` and `envSecret()` become values later, not in this project

Settled 2026-10-29. All four combinations exist in the model: config and secrets, each deploy-time or runtime. `envParam()` and `envSecret()` were the first attempt at this problem; they will return values, the special handling of environment variables will be replaced by config adapters and secret adapters, and the two functions will then create a persisted resource for a value instead of passing it through. That lands with the `module-input` project. In this project, `environment.name` is the only provided value, and the two functions keep their current types; a computed value may return what they return today.

## 11. A public URL is a resource; a resource may carry an edge and options from construction

Settled 2026-10-29. A public URL lowers to a RoutingUrl whose lifecycle Alchemy manages, so by the glossary's test it is a resource by kind; it is a driver by role, since it depends on what it serves and nothing calls it. To build it, core lets a resource declare dependency slots and wire them when the node is constructed (`resource({ inputs, deps })`), and carry plain-data `props` that Load's second pass resolves. The slice spec for C1 pins the mechanism. This amends the resource decision (ADR-0013), which modelled a resource as a producer only, with no dependency slots of its own. Settled with Will after the design review, 2026-10-29: a resource's `provides` became optional, because a public URL depends on the service's exposed HTTP interface and exposes nothing (ADR-0063, amending the earlier wording that it provides its HTTP ingress point); the producers are `deps`, with the meaning `deps` has at `provision()`; the configuration is `props`; a computed value may not return a secret or param source. Will also noted that the glossary's Input and Output are inverted against the ports-and-adapters model (what a node is called through is its input port; what it calls is its output port); that rename is its own decision record, written beside C1.

## 12. A deploy never takes a serving hostname out of service by accident

Settled with Will, 2026-10-29. Two rules for a named hostname:

- **A hostname nobody has set up yet does not block the deploy.** Once the RoutingUrl record exists (P2), a deploy that declares a hostname with no ownership proof and no DNS succeeds. Its output says how to prove ownership of the domain and which CNAME to publish so the hostname can receive traffic. Until P2, `Prisma.CustomDomain` cannot exist without both records, so the deploy fails with the error the upstream resource gives (alchemy-run/alchemy#2698 names the TXT record).
- **A serving hostname is never replaced by one that cannot serve.** When a public URL's hostname is serving traffic and the deploy would change it to a hostname whose ownership is not verified or whose DNS does not point at the platform, the deploy fails without changing the public URL; other changes in the same deploy may already be made. The error names both hostnames and the records to publish first. Removing the public URL, or switching it to `publicUrl.prismaBuild()`, is an explicit choice and goes through.

**How each step holds the second rule.** In P1 it holds with no code of its own: the hostname is part of the custom domain's Alchemy resource id, so a change is a new resource plus the removal of the old one, and Alchemy deletes removed resources only after every create has succeeded. The platform refuses the new custom domain, the deploy fails, and the old one is never deleted. A test proves it. From P2 on this no longer happens by itself: a hostname change updates the same RoutingUrl row, and the platform accepts a row whose hostname is not ready. So the RoutingUrl resource (U2) checks it explicitly before it changes the hostname on a row that is serving, or the platform refuses that update itself, which also protects Console users. U2's and P2's specs choose which.

**What U2 chose, and its limit (2026-11-20).** The Alchemy resource checks it. That check copies the platform's rule for when a hostname points at the switchboard, and it cannot see a RoutingUrl in another workspace that holds the new hostname, so in that one case the change goes through and the new hostname stays pending. The client check is a stopgap: the lasting fix is the platform refusing the update itself, which the U2 plan records as a platform request.

**What this amends.** ADR-0060's consequence "Changing a hostname replaces it … the old one stops being served, and the new one serves once verified" becomes: a change to a hostname that can serve replaces it; a change from a serving hostname to one that cannot serve fails the deploy. The ADR was amended with P1, because P1's guide already describes the rule.

## 13. In Alchemy a domain ownership is a plain workspace resource, and it owns its TXT record

Settled with Will on 2026-11-24, for the Alchemy pull request (alchemy-run/alchemy#3529). Note 7's rule for Composer does not change: Composer never records or deletes a domain ownership.

**What Will said.** "For Composer purposes, there's no reason you'd want to delete a domain ownership record. For Alchemy, we're aiming to model resources in the platform's model, so actually, it may not be appropriate to remove the delete operation. If you want to control whether or not this domain ownership record exists for this particular workspace, Alchemy should be unopinionated and just give you the CRUD operations for you to control." And: "If you're modeling the domain ownership record in Alchemy, you're modeling resources at the workspace level. It's really up to you how that relates between projects in the platform. It's only Composer that decides that Alchemy's scope will be isolated to one project as a container. Alchemy doesn't have that concept."

**Why.** Alchemy's maintainers review the pull request. Each behaviour that differs from how an Alchemy resource normally works is something they can object to. Will, on removing the rule that took an `unverified` row without `--adopt`: "If we're being more consistent with Alchemy's typical model, there's less opinionated stuff for the Alchemy team to complain about."

**What follows for `Prisma.DomainOwnership`.** Destroy deletes the row; a user who wants to keep it uses Alchemy's retain policy. A row the stack did not record needs `--adopt`, whatever its status. Two stacks that declare the same domain share one row, and destroying either removes it for both; Will accepted that ("Yeah, I think that's correct").

**The TXT record belongs to the domain ownership.** Will: "It seems like a bad idea for a routing URL to have DNS if it's actually the domain ownership record that requires the DNS records. Perhaps we should remove this from the routing URL and keep it only on the DO." So `Prisma.RoutingUrl`'s `dns` publishes the CNAME, which is the RoutingUrl's own record, and `Prisma.DomainOwnership`'s `dns` publishes the TXT record. This replaces the decision of 2026-11-20 that the RoutingUrl's `dns` publishes both.

**The platform's end state to design for.** Will: by the end of this project the platform checks verified domain ownerships again, and one whose TXT record is gone becomes `expiring` and later `unverified`. On 2026-11-24 the daily job looked only at `expiring` ones; that is a gap being closed, not a property to rely on.

**A site declares its domain ownership, or is given one.** Settled with Will on 2026-11-25. He asked for Alchemy's own patterns, and expected "a user can deploy a whole site, completely, from a single Alchemy stack", while several sites under one domain need a domain ownership "not owned by a single site/app". So `Prisma.Website` declares a domain ownership for its own hostname unless `domain.ownership` passes one, declared elsewhere in the stack or found with `Prisma.DomainOwnership.lookup`. The site no longer adopts a row on its own ("drop adopt(true)"). A domain ownership warns about itself while it is `unverified` or `expiring`, and an unverified one is read again on every deploy, so `alchemy plan` lists it as an update until Prisma verifies it; Will accepted both. The design: [slices/u2-routing-url-resource/website-domain-design.md](slices/u2-routing-url-resource/website-domain-design.md).

The plan and its reviews: [slices/u2-routing-url-resource/domain-ownership-crud-plan.md](slices/u2-routing-url-resource/domain-ownership-crud-plan.md).

## 14. P2 amends ADR-0060 for the domain ownership Composer asks the platform to create

Recorded 2026-12-04. ADR-0060 still says "Composer never creates a claim" and that the platform creates the claim, verified, when it finds the TXT record. Since note 7 (settled 2026-11-06) and prisma/pdp-control-plane#6153, that is not how it works: P2 sends `createDomainOwnership: true`, and the platform creates an `unverified` domain ownership for the exact hostname when none covers it. What still holds is the reason in the ADR: a claim belongs to the workspace, so Composer never records one in its state and never deletes one, and destroying an environment leaves it. The spec requires recorded decisions to be updated before the code that depends on them merges, so P2's pull request amends ADR-0060 to say this, with the cost note 7 accepted: every named hostname a deploy declares leaves a domain ownership row in the workspace, including one a later deploy renames or removes.
