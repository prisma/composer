# The `auth` module — why it is shaped the way it is

The `auth` module (`packages/1-prisma-cloud/2-shared-modules/auth`) provides
signup, login, sessions and JWT verification by hosting
[Better Auth](https://www.better-auth.com/) in a Compute service. It exposes a
public HTTP surface (`api`) and two rpc interfaces (`session` and `admin`), plus a
stateless `jwtVerifier()` dependency.

How to use it is in the package
[README](../../../packages/1-prisma-cloud/2-shared-modules/auth/README.md).
This note records why the main decisions went the way they did, and what was
rejected.

## The schema ships as a Prisma ORM extension pack

Better Auth owns its Postgres tables. Consumers need real foreign keys to the
auth user table, and the framework must be able to check the schema is there.

The auth package ships a Prisma ORM extension pack (`id: 'auth'`) with the Better Auth schema contract and authored migrations. The consumer lists it in `extensions`, under `orm`, in their `prisma.config.ts`. The deploy's one migration step then brings every contract space in the database to its head, the database records one contract signature per space, and consumer models get a foreign key to `auth:auth.User` through Prisma ORM's cross-contract relations. A dedicated auth database is the same mechanism with an empty app space; it is not a separate mode.

Rejected:

- **Run Better Auth's own migrator at boot against a plain Postgres
  dependency.** Nothing the framework can see would assert the schema, boot-time
  DDL from a third-party migration engine is the kind of nondeterministic
  change the framework avoids, and consumers would get no foreign keys.
- **A dedicated Postgres contract per mode** (exact match first, "slice
  satisfaction" later). This assumed Prisma ORM could not hold several
  contracts in one database. It can: contract spaces, pack-shipped migrations
  and per-space signatures are all shipped Prisma ORM features.

The emitted contract names the extension, and the ORM refuses to build a client for it without a runtime component of the same id. The package ships that as its own entrypoint, `/auth/runtime`, which the app passes to `db.clientWith` ([ADR-0055](../90-decisions/ADR-0055-the-postgres-binding-builds-clients-with-the-apps-options.md)). It is not a member of the pack, so the pack's migrations and contract stay out of the app's bundle.

## The schema check runs at deploy time

The `db` dependency carries a requirement: the `auth` pack at the installed
package's head hash. A deploy preflight checks that the wired database's
Prisma ORM config lists the pack at that hash, before the migration step runs
(`runPackPreflight` in `target/src/preflight.ts`). Wiring-time contract
matching (`dataContract().satisfies`) deliberately says yes to any pack
requirement.

Rejected:

- **At wiring time**, by reading the emitted contract's `extensions`. The emitted contract is a derived file that can lag both the installed package and the live database.
- **At boot**, by reading the auth space's signature. A green deploy followed
  by a service that refuses to start is the worst failure shape; boot is too
  late.

## Browsers go through a proxy on the app's origin

The consumer app forwards `/api/auth/*` to the auth service with the handler that the shipped `authProxy()` dependency hydrates to. Browsers get first-party httpOnly cookies, there is no CORS setup, and magic-link URLs land on the app's own origin.

Rejected as the default: browsers talking to the auth service's origin
directly. Cross-origin cookies are what browsers keep breaking. The workable
variant, a bearer token in JavaScript-readable storage, is a worse security
default (an XSS bug becomes session theft), and redirect flows such as magic
links then land on the auth origin. The direct-with-bearer shape stays
documented as the alternative for single-page and mobile apps; the bearer
plugin is enabled either way.

Better Auth's own examples assume it runs inside the app. With the proxy, the browser-facing side is unchanged: same paths, same `createAuthClient`, and any UI kit works. What changes is in-process `auth.api.*` calls; their replacement is JWKS verification plus rpc, which is Better Auth's own documented multi-service pattern. One read goes over the raw `api` port instead: a server that renders a page passes the visitor's cookie to `/api/auth/get-session`. The `session` port can't serve it, because `getSession` takes the raw token, and the app holds only a signed cookie it can't check.

## Each proxied visitor has their own rate limits

Better Auth limits requests per path and client address, to slow down password guessing and abuse of the routes that send mail. On Prisma Compute the edge tells a service who connected in `Prisma-Connecting-IP`. For a request that the app forwards, that is the app's address. If the auth service counted by it, all visitors would share one counter per path, and one person who keeps attempting sign-ins would keep everybody else from signing in.

So `authProxy()` tells the auth service the visitor's address, and proves that it may:

- It reads the address from `Prisma-Connecting-IP` on the visitor's own request to the app. The whole protection rests on visitors not being able to choose that value, and the platform promises that: [its changelog entry of 2026-10-09](https://github.com/prisma/web/blob/62ca57fa3/apps/site/content/changelog/2026-10-09.mdx) says that the header holds the address of the client that made the request, and that any `Prisma-*` header a client sends is dropped before the request reaches the app. The link is to a fixed commit, because the current page no longer includes this text. Our own deploy on 2026-12-24 confirmed that a made-up value is replaced. The proxy sends the address as `x-composer-client-address`. Its name can't start with `Prisma-`, because the edge would drop it.
- It sends its service key as `x-composer-service-key`. `Authorization` belongs to the browser, whose bearer token Better Auth reads. `authProxy()` is a dependency because that is how a value the deploy generates reaches the proxy without being handed to application code: the key is issued for the connection, as an rpc caller's is, but it is a separate kind of key that opens no rpc method ([ADR-0030](../90-decisions/ADR-0030-rpc-callers-verified-with-an-auto-provisioned-service-key.md)).
- The auth service is public, so it believes the address only when the key is in the set the deploy provisioned. `serve()` lets every caller through where no set was provisioned (local runs, tests); this check does the opposite and believes nobody. The two have separate sets, so `serve()` refuses the proxy's key on `session` and `admin`, and an rpc key proves no address. One function reads and compares both. The deployed service and `startLocalAuthServer` serve the same handler. It always removes both of our headers, and puts a proven address into `Prisma-Connecting-IP`, the one header Better Auth reads. So the Better Auth options trust nothing that only this handler makes safe, and an embedded Better Auth can share them. An address that isn't valid counts in one counter that all such requests share.

Without an address or an accepted key (`prisma dev`, or an app that is still older than the auth service during a deploy), the request is counted by the `Prisma-Connecting-IP` the auth service itself receives, if any. That is how direct callers are counted too: by their own address. An auth service that is still older than the app ignores both headers and counts as it did before. Sign-in keeps working in every case.

Better Auth's default, `X-Forwarded-For`, is not used. Measured on a real deploy on 2026-12-24, it names an address of the platform, neither the visitor's nor the app's, and it changes between calls.

What this accepts:

- People behind one address share a counter. So do all visitors when a CDN or a gateway stands in front of the app, and everybody whom server code signs in with `authApi.fetch`.
- Guesses through the app are limited per address, no longer over all addresses together. The public auth service already allowed that to direct callers.
- Better Auth stores the same address in `session.ipAddress`, which `getSession` and `listSessions` return, so it now holds the visitor's address, or their `/64` network for IPv6, which is personal data.
- The proxy's key is a credential in the environment of the app's service. Whoever has it can choose the address they are counted by, and so get past the rate limits, use up another visitor's, or put a false address into `session.ipAddress` of a session they start. `session` and `admin` refuse it.

Rejected:

- **Believing a forwarded address without proof.** Anyone could call the auth service directly with a new address for each guess.
- **`authProxy(api, { session })`, with an rpc method that hands out a key.** It would show a credential to application code, and add a call to the sign-in path.
- **Keeping `authProxy(api)` beside the dependency.** One name would have two protections, and every existing app would keep the weaker one until its owner read about it.
- **A limit per account instead.** One visitor could still try many accounts, and could lock a chosen person out.

`auth-options.ts` removes the limit from `/get-session`, `/token`, `/jwks` and `/sign-out`, for two reasons that must both hold. Apps call these routinely for every visitor, so where visitors share an address their number grows with traffic. And the only secret any of them accepts is a random 32-character session token, which can't practically be guessed. Paths such as `/list-sessions` and `/revoke-sessions` stay limited because people call them rarely. `/verify-password` and `/delete-user` take a password and have only the blanket limit (100 requests, restarting only after 10 seconds without an allowed one), so they must keep it. Sign-in, sign-up, magic links and requests for a password reset have stricter limits of their own.

The cost: direct callers can send these four without limit too, and most cost a database query. Counting per visitor would allow a limit there again; see [`.drive/deferred.md`](../../../.drive/deferred.md).

## A failed sign-in says why

The browser shows the same "could not sign in" whether the password was wrong, the visitor met a rate limit, or the auth service was not running. In a simulation the platform answered `503` in place of the auth service. The agent looking after the app found an empty log and rolled back a change that was good. On a `503` the auth service never sees the request, so only the app can log it.

So `authProxy()` logs one line for each `429` and each `5xx` that it passes on, as it already did when it got no answer at all. The line says what happened. For a `429` it says that the request was refused before any password or session was checked, because the usual way to that limit is a few wrong passwords. For every other failure it says that this is not a wrong password or an expired session, and for a `5xx` answer it sends the reader to the auth service's own log. When the proxy can't send the request at all, it doesn't name that log, because the app's own route can be the cause. No line says that the last deploy is innocent: a deploy can break the auth service through its wiring, its input, a package or the database.

The line names the method and the action, never the rest of the path, the query, the body or an address. The action is one from a list of those that Better Auth serves; any other path is logged as `/api/auth`. Otherwise a visitor could write words of their own into a log that agents read and act on. A test compares the list with the endpoints of the configured Better Auth. The answer goes to the browser unchanged.

The status decides what the line says. The content type can't: Better Auth's `429` and the platform's `502` and `504` are all `text/plain`. Better Auth, as this module configures it, answers no `502`, `503` or `504` of its own, so these come from the platform. A `504` can follow a request that did reach the auth service, so the line says that the platform got no answer, not that the auth service wasn't reached.

What this accepts:

- **One line for each refused guess, with no bound.** Somebody who guesses passwords fills the app's log. A server's access log does the same, and an owner who looks for an attack needs those lines. Counting or sampling would add state to the proxy for little.
- **The platform's `404` page is not logged.** It is the answer when nothing is deployed at the auth service's address. The auth service answers `404` itself for a path it doesn't know, so the status doesn't tell the two apart.

A `429` also carries `Retry-After`, the standard header, with the value of Better Auth's own `X-Retry-After`, which standard HTTP tools don't look at. The handler that the deployed service and `startLocalAuthServer` share adds it, so direct callers get it too. A Better Auth plugin can't: the rate limiter's answer skips the plugins' `onResponse`.

## Embedded use is a plain library export, not a module

A module has the same boundary as a service and is not something you embed in
your process
([ADR-0016](../90-decisions/ADR-0016-a-module-has-the-same-boundary-as-a-service.md)).
So running Better Auth inside the consumer's own service is designed as a
plain library export (`./embedded`) that shares `buildAuthOptions()` with the
service, which keeps the two shapes behaving the same. It is not a module and
exposes nothing. The consumer lists the same pack in their own config.

This export has not shipped yet; see [`.drive/deferred.md`](../../../.drive/deferred.md).

## Sessions are stateless JWTs with opt-in revocation

By default a consumer verifies a 15-minute EdDSA JWT against the instance's
JWKS, with no database access. A route that needs instant logout calls
`session.getSession` over rpc, which reads the session row; a revoked session
is a deleted row.

Rejected: checking revocation on every request (it removes the reason to use
a JWT) and longer token lifetimes (they widen the window after logout for no
consumer benefit).

Verification checks signature and `exp`/`nbf` only, not `iss`/`aud`. The
verifier only trusts keys fetched from the instance it is wired to, and
instances never share keys.

## The session and admin interfaces query the database directly

The `session` and `admin` handlers read and write the auth tables with SQL,
instead of calling Better Auth's admin plugin. The plugin authorizes by an
admin's session; these ports are authorized by wiring, through the per-binding
service key
([ADR-0030](../90-decisions/ADR-0030-rpc-callers-verified-with-an-auto-provisioned-service-key.md)).
Faking an admin session on the server to satisfy the plugin would be a hack.
Where a handler writes what Better Auth would write (for example
`admin.createUser`), it uses Better Auth's own hasher and id generator.

## Admin-port conventions

These came from the auth and email modules and should carry over to other
modules' admin interfaces:

- **Method names are unique across a service's exposed interfaces.** rpc dispatch is flat
  (`POST /rpc/<method>`), so `session.getUser` and `admin.getUser` would
  collide when `serve()` is constructed. The admin lookup is called `findUser`
  for this reason.
- **Pagination**: keyset cursor (an opaque base64url string of the sort key),
  `limit` from 1 to 200 with a default of 50, newest first, and filters that
  combine with AND.
- **Split consumer reads from operator actions.** Auth puts runtime checks on
  `session` and operator actions on `admin`. Email has one `outbox` port that
  only reads; auth's `admin` port also changes state (ban, revoke, create,
  remove).

## An rpc port should be mounted only if something is wired to it

The settled direction, not yet built: a service's rpc port exists on the
network only when at least one consumer is wired to it, and it accepts exactly
the keys of those wired edges. An unwired admin port would be absent, not
merely protected by a 401. Exposing a surface publicly, outside the topology,
would become its own explicit binding supplied by the root module.

Rejected: keeping one flat listener and partitioning keys per port. That
hardens the listener but keeps every port reachable by default.

Today `serve()` mounts every rpc port on one flat listener, with one accepted
key set for the whole service. The platform gives each Compute version one
port and one public URL, so the first version of this model would be
per-port path prefixes on that listener. See the wired-egress entry in
[`.drive/deferred.md`](../../../.drive/deferred.md).

## Not in v1

Social OAuth (option-driven per-provider secret slots are reserved, no
providers ship), organizations, 2FA, passkeys, username and phone login,
rotating the instance secret (it would invalidate every session and the
encrypted JWKS keys), impersonation, exposing the instance secret to
consumers, an admin web UI, and least-privilege contract slices for consumers
sharing one database.

## Related

- [`email-module.md`](email-module.md) — auth sends verification, reset and
  magic-link emails through it with its own templates.
- [ADR-0022](../90-decisions/ADR-0022-data-deps-carry-a-prisma-orm-contract.md)
  — data dependencies carry a Prisma ORM contract.
