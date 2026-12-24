# @internal/auth

Signup, login, sessions, and JWT verification as a composed module wrapping
[Better Auth](https://better-auth.com) (in-process TypeScript library — not a
remote IdP), published as `@prisma/composer-prisma-cloud/auth`. One dedicated
Compute service; the schema ships as a Prisma ORM extension pack; the
instance secret is platform-minted.

## Contract scope

Three ports, one service behind them — least privilege is a WIRING choice:

- **`api`** (a raw HTTP port, `rawHttpContract` from `@prisma/composer/http`) — the public Better Auth surface (`/api/auth/*`): signup, login, logout, self-service account deletion, JWKS, token minting. Publicly reachable, and it needs no service key (unlike the rpc ports) — it IS the authentication: Better Auth authenticates each request itself (account deletion needs a signed-in session) and rate limits it (see Rate limits below). Three consumer dependencies bind to it:
  - `authProxy()` → `(request: Request) => Promise<Response>` — the handler for your app's `/api/auth/*` route. The deploy issues it a service key, with which it tells the auth service each visitor's address. The key is a credential in your service's environment: whoever has it can choose the address they are counted by, and so get past the rate limits, use up another visitor's, or put a false address into `session.ipAddress` of a session they start. The `session` and `admin` ports refuse it.
  - `rawHttp()` from `@prisma/composer/http` → `{ url, fetch }` — for calls your server makes itself, such as [reading who is signed in](#who-is-signed-in-in-a-page-rendered-on-the-server). Any raw HTTP slot accepts this port, so a test double or another auth server can fill the same slot.
  - `jwtVerifier()` → `verify(token)` — stateless JWT verification over the instance's JWKS (jose remote JWKS, 30 s clock tolerance). Resolves `null` for ANY invalid token content; throws only on operational errors (JWKS unreachable). No DB access — that is its whole value.
- **`session`** (rpc) — consumer-facing online checks: `getSession(token)`
  (null for unknown/expired/banned-owner — one shape, no error; a revoked
  session is a deleted row, so this is the instant-logout read) and
  `getUser(id)` (profile rendering off a JWT `sub` without admin wiring).
- **`admin`** (rpc) — the tier-1 admin path: `findUser` (exactly one of
  id/email; email match case-insensitive), `listUsers` (query/banned
  filters, keyset cursor), `listSessions`, `revokeSession`,
  `revokeUserSessions` (idempotent deletes), `banUser` (ban implies
  revoke, atomically), `unbanUser`, `createUser` (see Provisioning
  accounts below), `setEmailVerified`, `removeUser` (see Deleting
  accounts below).

Wire each port only where it belongs: the app gets `api` + `session`; the
back office alone gets `admin`.

`/api/auth/*` is the browser surface. Better Auth checks the origin of any request other than a `GET` that carries a cookie, and of sign-in and sign-up requests that look like they came from a browser because they carry an `Origin`, a `Referer` or any `Sec-Fetch-*` header. It refuses a missing `Origin` with `403 MISSING_OR_NULL_ORIGIN`. Node's built-in `fetch` sends `Sec-Fetch-Mode` on every request, so a Node script that signs in or up (directly or through `authProxy`) is refused unless it sends an `Origin` that is in `trustedOrigins` (the module's `baseUrl`). Server-to-server work belongs on the rpc ports instead, except reading a visitor's session from their cookie ([below](#who-is-signed-in-in-a-page-rendered-on-the-server)).

## Golden-path wiring

```ts
// module.ts (the root)
import { appRoot, resolve } from '@prisma/composer';
import { serviceOrigin, variable } from '@prisma/composer-prisma-cloud';
import { auth } from '@prisma/composer-prisma-cloud/auth';
import { email, emailDeliveryModes } from '@prisma/composer-prisma-cloud/email';
import { postgres } from '@prisma/composer-prisma-cloud/orm';
import { type } from 'arktype';
import { appContract } from './src/contract.ts';
import apiService from './src/api/service.ts';

const appInput = type({ EMAIL_DELIVERY_MODE: type.enumerated(...emailDeliveryModes) });

export default appRoot('app', { input: appInput }, ({ environment, input, provision }) => {
  const db = provision(
    postgres({
      name: 'database',
      contract: appContract,
      config: './prisma.config.ts',
      targetRef: resolve([environment.name], ([name]) => (name === 'dev' ? '@contract' : name)),
    }),
    { id: 'database' },
  );
  const mail = provision(email(), {
    id: 'mail',
    input: {
      deliveryMode: input.EMAIL_DELIVERY_MODE,
      from: 'accounts@example.com',
      deliveryCredential: provision(variable.secret({ name: 'EMAIL_DELIVERY_CREDENTIAL' })),
    },
  });
  const identity = provision(auth(), {
    id: 'auth',
    deps: { db, email: mail.send },
    input: { baseUrl: serviceOrigin('app.api') }, // the PUBLIC app origin
  });
  provision(apiService, {
    id: 'api',
    deps: { db, authProxy: identity.api, verifier: identity.api, session: identity.session },
  });
});
```

`email` is required: sign-up, password reset and magic links send mail. `EMAIL_DELIVERY_MODE` and `EMAIL_DELIVERY_CREDENTIAL` are explained in the [email module](../email/README.md).

Every deploy migrates the database to its `targetRef`. Here `prisma dev` migrates to the contract the commit emits, and a deploy to the environment `production` migrates to the ref `migrations/app/refs/production.json`, which you commit after planning a migration: `prisma migration ref set production <newest migration directory>`.

```ts
// src/api/service.ts: the app service declares its dependencies
import node from '@prisma/composer/node';
import { rpc } from '@prisma/composer/service-rpc';
import { compute } from '@prisma/composer-prisma-cloud';
import { authProxy, authSessionContract, jwtVerifier } from '@prisma/composer-prisma-cloud/auth';
import { postgres } from '@prisma/composer-prisma-cloud/orm';
import { appContract } from '../contract.ts';

export default compute({
  name: 'api',
  deps: {
    db: postgres(appContract),
    authProxy: authProxy(),
    verifier: jwtVerifier(),
    session: rpc(authSessionContract),
  },
  build: node({ module: import.meta.url, entry: 'server.js' }),
});
```

```ts
// in the app service: first-party cookies via the proxy (the browser golden path)
const { authProxy, verifier } = service.load();
// route /api/auth/* → authProxy(request); verify API calls with verifier.verify(<bearer>)
```

The database is a BOUNDARY dependency: the root decides dedicated vs shared. `baseUrl` is the public origin browsers see (scheme+host, no trailing slash, no path) — bind it with `serviceOrigin('<app>.<service>')`, the service's full address, so each environment trusts its own URL, or a field of the root's input, such as `input.AUTH_BASE_URL`, for a custom domain. The instance secret is platform-minted inside the module; rotation is unsupported in v1 (rotating would invalidate every session and the encrypted jwks rows).

`examples/auth` is a complete, deployable app with a database of its own for auth: its contract has no app tables, and its `api` service doesn't depend on `db`.

## Who is signed in, in a page rendered on the server

The browser sends your app only a signed cookie. `session.getSession(token)` takes the token inside it, which your app can't check, so pass the cookie to the auth service. That takes a dependency of its own beside `authProxy`, on the same port: `authApi: rawHttp()` (from `@prisma/composer/http`) in the service, wired with `authApi: identity.api`.

```ts
import { type } from 'arktype';

const sessionAnswer = type({ user: { id: 'string', email: 'string' } }).or('null');

export async function signedInUser(request: Request): Promise<{ id: string; email: string } | null> {
  const response = await authApi.fetch('/api/auth/get-session?disableRefresh=true', {
    headers: { cookie: request.headers.get('cookie') ?? '' },
  });
  if (response.status !== 200) throw new Error(`get-session answered ${response.status}`);
  return sessionAnswer.assert(await response.json())?.user ?? null;
}
```

A visitor who isn't signed in gets `200` with `null`. Any other status means the check failed, not that the visitor is signed out, so show an error and not the sign-in page. `disableRefresh=true` reads the session without extending it, so there is no new cookie to pass on. A session read only this way ends seven days after sign-in. It is extended when the browser itself calls `/api/auth/get-session` through `authProxy()`.

## Rate limits

Better Auth counts requests per path and client address, in the memory of each running instance. On a deployed app `authProxy()` tells the auth service each visitor's address, so **each visitor has their own counters**:

| Path under `/api/auth` | Limit |
| --- | --- |
| `/get-session`, `/token`, `/jwks`, `/sign-out` | none |
| `/sign-in/*`, `/sign-up/*`, `/change-password`, `/change-email` | 3 in 10 seconds |
| `/sign-in/magic-link`, `/magic-link/verify` | 5 in 60 seconds |
| `/request-password-reset`, `/send-verification-email` | 3 in 60 seconds |
| everything else | 100 in 10 seconds |

Attempts less than ten seconds apart keep adding up, so the fourth sign-in is refused until ten seconds after the last allowed one. The other limits work the same way with their own times. A refused request is answered `429`, and the standard `Retry-After` header holds the seconds to wait. `X-Retry-After`, Better Auth's own header, holds the same number. The limits can't be changed today.

The four paths without a limit are the ones apps call routinely for every visitor, so their number grows with your traffic. The only secret any of them accepts is a random 32-character session token, which can't practically be guessed. Anyone who calls the auth service directly can also send these without limit, and most cost a database query.

Some visitors still share a counter, and one of them can use up the limit for the others:

- People behind one address, such as an office. IPv6 addresses count per `/64` network.
- Everybody, when a CDN or a gateway stands between the visitors and your app. Your app then sees only the address of the CDN or the gateway. There is no setting for this yet, so don't put the CDN in front of `/api/auth/*`. For example, serve only your static files through it, from a hostname of their own.
- Everybody your server signs in itself, for example with `authApi.fetch('/api/auth/sign-in/email', …)`. Those requests carry your app's address. Send sign-ins through `authProxy()` instead.
- Everybody under `prisma dev`, where nothing reports a visitor's address.

The limits slow down one address. Somebody who guesses from many addresses gets a counter for each.

The auth service believes a visitor's address only from a caller with a service key that the deploy issued, so nobody gets a fresh counter by sending an address themselves, through your app or directly. Whoever calls the auth service directly is counted by the address they connect from.

**The visitor's address is stored.** Better Auth keeps the address a session was started from in `session.ipAddress`, and `getSession` and `listSessions` return it. For sign-ins through `authProxy()` it is the visitor's address, which is personal data. For direct calls it is the caller's, so a sign-in that your server makes with `authApi.fetch` stores your app's address. For IPv6 only the `/64` network is stored, such as `2001:0db8:0001:0002:0000:0000:0000:0000`, so a search for the full address finds nothing. Behind a CDN or a gateway it is the address of the CDN or the gateway.

## When signing in fails

If people can't sign in to a deployed app although their password is right:

1. **Look at what the last deploy changed.** The app's pages can't stop the auth service. The wiring or input of `auth()`, a package upgrade or a change to its database can. A change to the app's route for `/api/auth/*` can also break sign-in.
2. **Read the log of the app service that has `authProxy()`,** and find the line for the failed request in the table below: `prisma service logs @<app>.<service>`.
3. **Read the auth service's log:** `prisma service logs @<app>.<auth module's id>.service`, for example `@shop.auth.service`.

For an environment other than production, the address is `@<environment>:<app>.<service>`. An address needs [a recent `prisma` CLI](../../../../docs/guides/deploying.md#using-an-address-with-platform-commands). The command prints the last 100 lines; `--tail 1000` prints more, which you need when many requests were refused with `429` since the failure.

`authProxy()` writes one line for each request that was answered `429` or `5xx`, or got no answer. None of them says that a password was wrong or a session expired. The line starts with `auth proxy:` and shows only the start of the path, such as `/api/auth/sign-in` for `/api/auth/sign-in/email`, because the rest can hold a token. For a path that Better Auth doesn't have, it shows `/api/auth`.

| The line says | What it means | What to do |
| --- | --- | --- |
| `429` | Too many requests from one address, or from visitors who share a counter. The request was refused before any password or session was checked. | Wait the seconds that the line and `Retry-After` name. In a test script, sign in once and reuse the session. If many visitors get it, they probably [share a counter](#rate-limits), and waiting doesn't solve that. |
| `502`, `503` or `504` | The platform answered, because it got no answer from the auth service. | See below. |
| `could not forward the request` | Your app could not connect to the auth service, or the connection broke. The visitor gets `502`. | If the line has `(TypeError)`, the app's route probably read the request's body before it called `authProxy()`. Pass the request on unread, or read a `request.clone()`. Otherwise see below. |
| another `5xx`, such as `500` | The auth service failed. | Read the auth service's log. It has the error. |

For `502`, `503` and `504`, the code of the app service that logged the line is not the cause, so rolling that back doesn't help. What the auth service's log shows decides what to do:

- **An error:** fix what it names. If it comes when the service starts, the last deploy may have caused it, through the wiring or input of `auth()`, a package upgrade or the database: fix or undo that. A deploy succeeds even when a service fails at its start.
- **No error:** try again. You need no password for that: `GET /api/auth/ok` on your app's address answers `{"ok":true}` when the auth service is reached. If it isn't, try deploying the same code again. Such a deploy changes nothing that runs, but it starts a service that the platform has as stopped. If that doesn't help either, report it to Prisma.

If there is no line for a failed sign-in, one of these happened:

- The auth service refused it, for example with `401` for a wrong password or `403` for an email address that isn't verified.
- Everybody gets `404`, because nothing is deployed at the auth service's address. `prisma deploy list` shows what is deployed.
- The request never reached `authProxy()`, for example because the app's route for `/api/auth/*` is broken.

## Provisioning accounts

An account an operator creates goes through the `admin` port, server to
server — never through the browser sign-up surface:

```ts
// in a service wired to `identity.admin`
const { admin } = service.load();
const { user } = await admin.createUser({
  email: 'ops@example.com',
  name: 'Ops',
  password: 'a-long-passphrase',   // optional; omit for a magic-link-only account
  emailVerified: true,             // optional; default false
});
```

`createUser` writes exactly what Better Auth's own sign-up writes — the
`user` row and, with a password, a `credential` account hashed by Better
Auth's own hasher — and sends no mail. The contract input applies the same
checks sign-up does (a well-formed email, a password of 8–128 characters),
so a caller mistake is a 400 at the rpc boundary; a duplicate email
(case-insensitive) is refused by the handler. Every refusal reaches a typed
rpc client as a thrown error, so a script cannot mistake it for success. `setEmailVerified({ userId, emailVerified })` flips
the flag a created account needs before `requireEmailVerification` lets it
sign in (`user: null` for an unknown id).

A deployed stack's rpc ports are reachable only by consumers in its graph:
a script on a laptop cannot call `admin.createUser`. The application
exposes its own operator route (allowlisted however it sees fit) from a
service wired to `admin`, and that route makes the call.

Invite-only applications close self-service sign-up with a module setting,
enforced by Better Auth itself, instead of filtering their proxy:

```ts
provision(auth({ signUp: 'closed' }), { id: 'auth', deps: { db, email: mail.send }, input: { baseUrl: … } });
```

`signUp: 'closed'` sets `emailAndPassword.disableSignUp` and the magic-link
plugin's `disableSignUp`: `/api/auth/sign-up/email` answers `400
EMAIL_PASSWORD_SIGN_UP_DISABLED`, and a magic link requested for an unknown
email is still sent but completes to an `error=new_user_signup_disabled`
redirect with no user created. Sign-in for existing accounts is unchanged.
Default `'open'`. Nothing about origin, CSRF, or `trustedOrigins` changes
either way.

## Deleting accounts

A signed-in user deletes their own account through Better Auth's
`POST /api/auth/delete-user`, reached through `authProxy()` like the rest
of `/api/auth/*`:

```ts
// browser, signed in (cookie through the proxy)
await fetch('/api/auth/delete-user', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password }), // optional when the session is < 24 h old
});
```

It needs a signed-in session (`401` otherwise), deletes only that
session's user (there is no `userId` parameter), and demands the current
`password` (`400 INVALID_PASSWORD`) or a session younger than 24 hours
(`400 SESSION_EXPIRED` — sign in again; magic-link users have no password).

An operator deletes an account through the `admin` port, server to server
— this module's database-direct rpc, not Better Auth's admin-session API:

```ts
// in a service wired to `identity.admin`
const { removed } = await admin.removeUser({ userId });
```

`removed: false` means no such user, so a retried deletion is not an
error. No mail is sent.

Both paths delete the `user` row, its sessions, and its accounts. Pending verification tokens are left to expire: an unused magic link (the email, 5 minutes) or reset (the user id, 1 hour); Better Auth deletes expired tokens the next time it checks any token. Your own rows follow your foreign key onto `auth:auth.User`: `onDelete: Cascade` deletes them with the user, `Restrict` refuses the deletion, and without an FK nothing links them. Data outside the database (uploaded files, other stores) needs your own cleanup first — route that deletion through your service and `removeUser`. Already-minted JWTs keep verifying until they expire (≤ 15 min, see Sessions & JWTs); `session.getSession(token)` is `null` immediately.

## The pack

Better Auth's tables (`user`, `session`, `account`, `verification`, `jwks` — Postgres schema `auth`) ship as a Prisma ORM extension pack with authored migrations — Better Auth's own migrator never runs anywhere. Consumers:

```ts
// prisma.config.ts
import authPack from '@prisma/composer-prisma-cloud/auth/pack';
import { defineConfig as orm, postgres17, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  orm: orm({
    contract: {
      path: './contract.prisma',
      requiredCapabilities: [...postgres17, ...postgresDriver],
    },
    extensions: [authPack],
  }),
  // deploy: …
});
```

`authPack` goes in the ORM's `extensions`, under `orm`. The `deploy` section has its own `extensions`, for deploy targets and build adapters.

Run `prisma migration plan` once — it materialises the pack's shipped migrations into `migrations/auth/` — and deploy: the ONE migration step creates and evolves the auth tables beside your own, marker-signed per space. On a shared database your own contract can FK `auth:auth.User` (cross-space relations are non-navigable in the generated client; the value is the real constraint):

```prisma
model Profile {
  id     String @id
  userId String @unique
  user   auth:auth.User @relation(fields: [userId], references: [id], onDelete: Cascade)
}
```

When your own tables share the database, build your client with the auth runtime extension:

```ts
import authRuntime from '@prisma/composer-prisma-cloud/auth/runtime';

const { db } = service.load();
export const orm = db.clientWith({ extensions: [authRuntime] });
```

`db.client` throws in that setup (`RUNTIME.MISSING_EXTENSION_PACK`), because your contract names the `auth` extension and `db.client` is built without it.

Upgrade procedure: bump this package → `prisma migration plan` (the new
shipped migrations materialise) → deploy. The deploy preflight fails loudly
when a wired database's config is missing the pack or is at a stale head.
A version whose section below says otherwise needs those steps instead.

### Upgrading from `authProxy(api)`

**Run your type check (`tsc`) before you deploy.** It reports the old call. A bundler such as `bun build` doesn't check types, so without it your app builds and deploys, and the service then fails when it starts, or at the first request to `/api/auth/*`, depending on where your code makes the call. The error shows the lines to change.

`authProxy()` is now a dependency. The earlier form took the hydrated `api` port, and all visitors shared each rate limit, so one person could keep everybody else from signing in. Change these lines; the migrations and the database stay as they are:

```ts
// service.ts, the service that forwards /api/auth/*
import { authProxy } from '@prisma/composer-prisma-cloud/auth';
deps: { authProxy: authProxy() },          // was: authApi: rawHttp()

// module.ts, where that service is provisioned
deps: { authProxy: identity.api },         // was: authApi: identity.api

// server.ts
const { authProxy } = service.load();      // was: const proxy = authProxy(authApi)
// route /api/auth/* → authProxy(request)  // was: proxy(request)
```

In tests that boot the service with `bootstrapService`, rename the input too: `authProxy: { url: auth.url }`. Tests that mock its dependencies pass a handler, `(request) => Promise<Response>`. Without a deploy there is no key, so all requests in a test share the limits: a fourth sign-in within ten seconds gets `429`.

If the service also calls `authApi.fetch(…)`, keep `authApi: rawHttp()` and its wiring beside the new dependency. Otherwise remove them, with the import of `rawHttp`. If your code names the type `AuthProxyTarget`, remove that too: it is gone.

`session.ipAddress` changes with this version. It held an address of the platform, and now, for sign-ins through `authProxy()`, holds the visitor's address or IPv6 network, which is personal data ([what exactly is stored](#rate-limits)). Sessions that already exist keep what they have.

### Upgrading to Prisma ORM 8.0.1

The ORM now refuses a stored migration file that has no format version, and your copy of this pack's migrations in `migrations/auth/` has none. Before you run any other `prisma` command on the new version, run the ORM's script that adds it: follow [Upgrading to Prisma ORM 8.0.1](../../../../docs/guides/deploying.md#upgrading-to-prisma-orm-801). The tables and the hashes do not change.

### Upgrading to a required `targetRef`

The app's database now needs `targetRef`, and every deploy runs the ORM's migrate to it, for the auth pack's contract space as for the app's. Add `targetRef` to the app's `postgres({ ... })` as shown above, commit a ref per environment you deploy with `prisma migration ref set <environment> <newest migration directory>` (run where the app's `prisma.config.ts` is), and remove any placeholder `db: { connection: … }` from that `prisma.config.ts`. The auth pack's own space always migrates to its shipped head.

### Upgrading to Prisma ORM 8.0.0-rc.26

Prisma ORM 8.0.0-rc.26 computes every contract hash in a new way, so the auth pack's storage hash moves from `24a0762cac2c89426d118c9a9a81876ebcf32eba11789722d7c907ba710dc60d` to `cb2e6cac77e993f93581b354f39af672267ae9c5888a156e68c00bb9087f769e`. The tables do not change. Follow [Upgrading to Prisma ORM's new contract hashes](../../../../docs/guides/deploying.md#upgrading-to-prisma-orms-new-contract-hashes): its script rewrites your copy of the auth pack's migrations in `migrations/auth/` with your own, and `prisma db sign` signs the auth pack's space with your app's.

A database that only `startLocalAuthServer` uses, such as one your tests create, has no project to run `prisma db sign` from. Point the server at a fresh database instead: on a database it set up under an earlier version, it now stops with the ORM's `CONTRACT.PRISMA_CONTRACT_SPACE_BEHIND` and changes nothing.

### Upgrading to Composer 0.34.0

Composer 0.34.0 moves to Prisma ORM 8.0.0-rc.20. The auth pack's contract no longer stores its `Tstz` type alias: each column stores its own type. The tables do not change, but the auth pack's storage hash does, from `0df0ef0989ec3dd95124dde6303fbe0572bbab08bebf00abff6a7955cadd786e` to `24a0762cac2c89426d118c9a9a81876ebcf32eba11789722d7c907ba710dc60d`. Your app keeps its own copy of the auth pack's migrations (`migrations/auth/` and the snapshot in `migrations/snapshots/0df0ef…/`), and Prisma ORM rc.20 refuses to load that snapshot as it is. Every database's marker also still holds the old hash. Until you follow these steps, `prisma deploy` and `prisma dev` fail at the migration step: first with `Contract-space contract validation failed for "auth"`, and after the script in step 3 with an error that the database is at a contract no migration of contract space `"auth"` reaches.

1. Commit your work, so the changes below can be reviewed and undone with git.
2. Upgrade `@prisma/composer`, `@prisma/composer-cli` and `@prisma/composer-prisma-cloud` to 0.34.0, `@prisma/orm-postgres` to 8.0.0-rc.20, and `prisma` to 8.0.0-rc.26 or later. An earlier `prisma` cannot read an rc.20 contract, so `contract emit` and `db sign` fail with `Cannot use 'in' operator to search for 'kind' in typeAlias`.
3. From the app's root, copy the Prisma skills into the project and run the ORM's type-alias script. Node does not run a TypeScript file from inside `node_modules`, which is why the script runs from the copy:

   ```sh
   prisma skills sync
   node .agents/skills/prisma-8/upgrading/app/upgrades/8.0.0-rc.19-to-8.0.0-rc.20/scripts/expand-type-aliases/expand-type-aliases.ts
   ```

   It renames `migrations/snapshots/0df0ef…/` to `migrations/snapshots/24a0762…/` and rewrites `migrations/auth/0001_init/migration.json` and `migrations/auth/refs/head.json`. It prints `0df0ef… -> 24a0762…`.
4. Run `prisma contract emit`. For an app whose own contract has no type aliases, this only moves the version stamps in `contract.json` and `contract.d.ts`.
5. Run `prisma db sign --db <url>` against every database of the app: production, each other environment and the local dev database. The database does not change; only its marker moves to the new hash. It prints `auth: signed 24a0762… (was 0df0ef…)`.
   - **Deployed environments.** A deploy never prints a connection string. Copy each database's connection string from the Prisma Console: the app's Project for production, and the Branch named after the environment for any other environment.
   - **The local dev database.** It must be running: `prisma db sign --db "$(prisma dev url database)"`, where `database` is your auth database's node address. A `prisma dev` that fails stops the app, and `prisma dev url` reports only a running database, so sign before you run `prisma dev` on the new version. A `prisma dev --detach` started before the upgrade keeps the database running. If the database is already stopped, start over with `prisma dev --fresh`, which deletes the local data.
6. Deploy and run `prisma dev` as usual.

The script also gives the rewritten `0001_init` migration a new hash, and each database's migration history keeps the old one. So `prisma migration status` no longer shows the auth pack's earlier migrations as applied, although it still reports the database as up to date. `prisma db migrate` does not run them again.

## Sessions & JWTs

Stateless JWTs by default: 15-minute TTL, EdDSA via the instance's JWKS at `/api/auth/jwks`. `verify()` requires the claims `sub`, `sid`, `email`, `emailVerified` and `exp`, and returns them as `userId`, `sessionId`, `email`, `emailVerified` and `expiresAt` (a `Date`). The token also carries the rest of the user record, such as `name`, `image`, `role` and the ban fields; the whole payload is in `claims`. Cookie sessions last 7 days (rolling, refreshed daily).

The trade-off is explicit: a revoked/banned session's already-minted JWTs
keep verifying until they expire (≤ 15 min). A route that needs instant
logout opts in per call with `session.getSession(token)` — a revoked
session is a deleted row. `iss`/`aud` are not validated in v1: the verifier
only trusts keys fetched from the wired instance, and instances never share
keys.

## Local dev

```ts
import { startLocalAuthServer } from '@prisma/composer-prisma-cloud/auth/testing';

const server = await startLocalAuthServer({ databaseUrl }); // e.g. `prisma dev`
// server.url            → real Better Auth + the real port handlers
// server.capturedEmails → { template, to, url } per send — read your
//                          verification / magic links straight from here
```

Real Better Auth, the real handlers, the same fetch topology as production; the pack's schema applies idempotently at boot; a fixed dev secret; rpc runs keyless. No cloud credentials anywhere.

The helper applies the schema with the Prisma ORM your app installs (`@prisma/orm-postgres`, a required peer, and `@prisma/orm-toolchain`, which Composer depends on). It carries no copy of its own.

## Email flows

Verification, password reset, and magic-link emails deliver through the
[email module](../email/README.md), wired as a boundary dependency:

```ts
const mail = provision(email(), { id: 'mail', input: { /* deliveryMode, from, deliveryCredential */ } });
const identity = provision(auth(), {
  id: 'auth',
  deps: { db, email: mail.send },
  input: { baseUrl: serviceOrigin('shop.web') },
});
```

Signup requires verification (`requireEmailVerification: true`; the
verification send fires on signup, and verifying auto-signs-in; an
`admin.createUser` account skips the mail and is verified when created
with `emailVerified: true`). Magic links expire after 5 minutes. The three templates ship with the module —
minimal semantic HTML plus a plain-text part; every interpolation is
HTML-escaped, and a link whose origin differs from `baseUrl` fails the
send rather than going out.

Delivery is fire-and-forget from auth's perspective: a failed send is
logged, never thrown (a down mail path must not brick signup), and each
send carries a deterministic idempotency key, so Better Auth retries
can't double-deliver. The email module's outbox is the operational
record — read delivery state back through its `outbox` port.

Locally, `startLocalAuthServer` captures sends in `capturedEmails` by
default, or accepts an `email` sender hydrated against the email module's
own local server so the outbox-readback path is the one production uses.
`examples/auth` runs the full loop both ways: signup → verification link
read back from the outbox → verify → login → magic link.

## Embedded mode

Arrives with slice S4: `createEmbeddedAuth()` (`./embedded`) — the same
`buildAuthOptions()` mounted in your own service, for the fully-in-process
shape.

## The SPA alternative

Documented fully in S2 alongside the browser flows: talk to the `api` port's
origin directly with `Authorization: Bearer` (the bearer plugin is enabled),
at the cost of the first-party-cookie golden path.

## Limits (v1)

No social providers (mechanism reserved, none ship) · no organizations /
2FA / passkeys / username / phone · no secret rotation · no impersonation · admin web UI is tier 2+ (the `admin` port is tier 1) ·
rpc bodies cap at 1 MiB.
