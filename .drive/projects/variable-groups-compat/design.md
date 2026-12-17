# How Composer uses variable groups and service variables

Written 2026-12-16. It replaces the design of 2026-11-20, which git history keeps. It is our best current judgement, so whoever builds from it should check it against the code and challenge what turns out to be wrong.

A user who opens a pull request or creates a branch in GitHub should get a complete new environment, with the right variables already in it. To make that possible, Prisma Cloud now lets the user put variables in groups and say which branch names each group is for. A new branch receives the variables of the group that matches its name.

The branch's variables are inputs to the app. The app's code says which services use each one. Composer also creates configuration of its own for each service, such as its database connection. Two things in Composer have to change:

1. Before a deploy, Composer asks the platform what the branch receives, and checks that everything the app needs is there.
2. During a deploy, Composer stores the configuration it creates for a service as variables on that service. Today it stores them on the branch.

## The platform decides what a branch receives

A project's variables are kept in **variable groups**. Every project has a `production` group and a `preview` group, and a user can add custom ones. A custom group says which branches it is for: one branch name, or every name that starts with some text.

Each branch receives exactly one group. The production branch receives `production`. Any other branch receives the custom group that matches its name best, or `preview` if none does.

A service can also have **service variables**, which belong to it alone. They are sent with the request that creates a deployment, and stay on the service for later deployments. Workspaces without early access cannot use them yet. A deployment receives its branch's group plus the service's own variables, and the service's value wins when both have the same name.

A service belongs to one branch, so `api` on `staging` and `api` on production have separate service variables.

**Branch overrides**, the older way to give one branch its own value, are being removed. Existing ones still apply, but the platform will stop accepting new ones three months after the Composer release that no longer writes them.

## The app declares the variables it needs from the branch

This already works, and it does not change. Composer calls a variable that the app declares this way a **platform variable**. The app passes it to the services that use it:

```ts
export default appRoot('shop', ({ provision }) => {
  const stripeKey = provision(variable.secret({ name: 'STRIPE_API_KEY' }));
  provision(billing, { input: { stripeKey } });
});
```

Composer tells `billing` the name of the variable to read. The platform supplies the value when the service starts, so Composer never sees it.

A user who wants `billing` to have a different key from the other services declares a second variable and passes that one to `billing`.

## Before a deploy, Composer checks what the branch receives

Today Composer looks up each variable itself, in `production` or `preview`. It does not know about custom groups. On a branch that receives one, it can report a variable as missing when it is set, or as set when it is missing.

Composer will ask the platform for the list of variables the branch receives (`GET /v1/branches/{branchId}/variables`), and compare it with what the app declares. For production, the branch is the project's default branch. If a required variable is missing, the deploy stops before it changes any resource, and the message names the group to add it to, which comes from `variableGroup` on `GET /v1/branches/{branchId}`:

```text
Deploy failed. 1 platform variable a service needs has no value:
  - STRIPE_API_KEY  (read by service "shop.billing", field "stripeKey")

Set it on the platform, then deploy again:
  - prisma project variable add 'STRIPE_API_KEY=<value>' --project 'proj_…' --group 'staging'
```

Composer will no longer suggest `prisma project env add … --branch`, because that creates a branch override.

The list also gives the time each variable last changed. As today, Composer redeploys a service when that time differs from the last deploy for a variable the service reads. That also covers a branch that starts receiving a different group, because the new group's variables have their own times.

The check looks only at the branch's variables. If someone sets a required variable on a single service in Console, the deploy still reports it as missing. A service variable exists only for that service on that branch, so an app that depended on it would fail on the next new branch.

## During a deploy, Composer stores each service's configuration as service variables

Composer gives a service two kinds of configuration:

- **`COMPOSER_` variables, for every service.** These hold what Composer's own code reads when the service starts: its port, its database connection, the addresses and keys of the services it calls, and similar.
- **Template variables, for template Services only.** A template Service is written as commands in `prisma.config.ts` and reads ordinary environment variables. Composer sets the URL of each service, and the connection details of each database and bucket, under names such as `API_URL` and `DATABASE_URL`.

Both are stored on the branch today: as overrides on a preview branch, and in the `production` group on production. Composer will instead send both in the request that creates the service's deployment, and the platform will store them on the service:

```jsonc
// POST /v1/services/{serviceId}/deployments, for the template Service "web"
{
  "portMapping": { "http": 3000 },
  "variables": {
    "COMPOSER_SHOP_WEB_PORT": "3000",
    "API_URL": "https://…",
    "DATABASE_URL": "postgres://…"
  }
}
```

Every template Service keeps receiving every template variable, because giving it fewer would change what existing apps receive.

The platform accepts variables only when a deployment is created, so a changed value has to create a new deployment. Composer records a fingerprint of the values it sent, and replaces a deployment whose fingerprint is different or missing. A deploy that changes nothing replaces nothing. The removals described below are left out of the fingerprint, because otherwise each removal would cause a second replacement on the next deploy.

A service that uses a database must still wait for that database's migration before its new deployment is created. Today template Services wait through the stored template variables, so the deployment needs its own link to the migration once those are gone.

The platform allows 50 variables on a service, and 50 entries in one request, where each removal counts as an entry. A `compute()` service is unlikely to reach that: the most we have found is eight. A template Service can, because it receives one variable per service, two per database and four per bucket. Composer counts the variables it is going to set before the deploy changes any resource, and stops with the service's name and the count if there are more than 50.

That count leaves out removals, which can also push a request over 50. A template app with 40 variables that moves to `compute()` would send 40 removals along with its new variables, and the platform would refuse the request on every attempt. We should ask Ty to stop counting removals toward the request limit. Variables that a user added to the service also count toward the platform's 50, and Composer does not count those.

### A user's variable with the same name on the branch is left alone

Suppose the user has `DATABASE_URL` on the branch, and the app also creates a database whose address goes to its template Services as `DATABASE_URL`. The services use the app's database. The user's variable stays on the branch, unchanged.

Today Composer marks each template variable it writes and refuses to deploy when the user already has one with that name, because it would overwrite the user's value. With Composer's value on the service and the user's on the branch, nothing on the branch is overwritten, so Composer can stop writing markers and the refusal can be deleted. So can the refusal for older projects where Prisma Cloud itself manages `DATABASE_URL`, for the same reason. An app that declares a platform variable managed by Prisma Cloud is still refused, as today.

### Values the app no longer needs are removed

The platform keeps a service variable until a deployment removes it. If an app drops a dependency, the old address and key would stay on the service, and every later deployment would receive them. For keys that is a security problem. A service that provides streams, for example, accepts calls that carry its key and refuses to start when it has none. With a leftover key, it would start and keep accepting calls after its last caller was removed from the app.

Composer keeps a list, for each service, of the names of the variables it may have stored there. When it creates a deployment, it sends `null`, which deletes the variable, for each name on the list that the app no longer uses. Before it sends those, it asks the platform which variables the service has (`GET /v1/services/{serviceId}/variables`) and leaves out the names that are not there. They would do nothing, but each counts toward the 50 entries in a request. Without that step, a refused request would leave its names on the list, and they could push every later request over the limit too.

It also removes any stored `COMPOSER_` variable that the app does not use, even if the list does not name it. Composer's record can be lost while the service stays, for example when a destroy fails to delete the service, and an old key must not stay behind. The prefix proves the variable is Composer's, because apps cannot use it.

Composer leaves every other variable on the service alone. If Composer sets a name that someone had already set on the service, Composer's value replaces it.

The list has to be right in two situations. If a deployment is created but fails to start, the platform has already stored its variables, so their names must be on the list. If a variable has been removed and the user then creates one with the same name, that name must no longer be on the list, or Composer would delete the user's variable. Two records in the deploy state cover both:

1. **What the last successful deployment left.** When a deployment succeeds, Composer records with it the names of the variables it set.
2. **What may be stored now.** Before Composer sends a request, it saves the list for that service. If the last deployment succeeded, the list is the names that deployment left plus the names about to be sent. If it failed partway, it is the previously saved list plus the names about to be sent.

Composer works out the list while it prepares the deploy, by reading both records before Alchemy plans anything. Later is too late: once Alchemy starts applying changes, it has marked the deployment as being replaced, and every replacement looks like one that failed partway. `routing-url-takeover.ts` already reads the deploy state at this point.

In one rare case this still deletes a user's variable: a deploy removes a name and then fails, and the user creates a variable with that same name on the service before the next deploy. We accept that, because Composer cannot tell the two apart from what the platform reports. The same happens when the user already has a variable on the service, the app adds an entry that uses its name, that deploy fails before it sends anything, and the app then drops the entry.

The list is not part of the fingerprint, so a change to the list alone does not replace a deployment. Every service has this list, and it is its own entry in the deploy state, because that entry is also what stops an older Composer (see the first deploy with 0.45.0, below). `prisma dev` has no list, because nothing outlives a local deployment.

A removal takes effect when the deployment is created. If that deployment then fails to start, the old one keeps serving with its own copy of the variables, but redeploying it from Console would start it without them. The failure message says to deploy the service successfully again first.

## `prisma dev` gives each service the same variables as before

`prisma dev` keeps every service's configuration in a local file, `env.json`. What changes depends on how the service runs:

- **A service that runs its built artifact** gets its configuration with its local deployment, as on the platform, and stops reading `env.json`.
- **A service that runs a development server** has no deployment, so it keeps reading `env.json`. Template variables are written there once for the whole app. If each service wrote its own, removing one service would delete `API_URL` for all of them.

## The first deploy with 0.45.0 moves Composer's variables from the branch to the services

No deployment made by an older version has a fingerprint of its variables, so the first deploy with the new version replaces each one once. Composer then deletes the values it had stored on the branch or in the `production` group, including the markers. Its deploy state already records each variable it created, by the platform's ID, so the user's own variables are not touched.

Two parts of this need care:

- **Deleting the old values must not wait for the old deployments to stop.** Today it does. A deployment with long-lived connections can take longer to stop than Composer waits, and the old values would then stay on the branch for another deploy, even though this one reported success. Composer should delete them once every new deployment is live, without waiting for the old ones, which have their own copies. The waiting comes from a dependency saved in the old deploy state. Composer already converts old state entries when it reads them, and can drop the dependency there.
- **Composer must not count its own old values as the user's.** An app might move from template Services to `compute()` in the same deploy as the upgrade, and now expect the user to set `API_URL`. The branch still has the one Composer wrote, which this deploy deletes. Composer already refuses in that case by looking for the marker. That check stays for as long as old markers can exist.

The release notes should say:

- **An older Composer cannot deploy that environment afterwards.** Each service's list of names is a new type of entry in the deploy state, which an older version refuses to work with. It stops before it changes any service. The error comes from Alchemy, the engine Composer deploys with, and suggests clearing the entry by hand. Users should upgrade Composer instead.
- **Deploy the upgrade first, and other changes to the app after it.** Composer's old values are still on the branch while that first deploy runs. If the same deploy also removed a dependency, the service would still receive the old address and key until its next deployment.
- **A service that Composer does not deploy may lose a variable.** Every service on a branch receives the template variables Composer stores there today, such as `DATABASE_URL`. After the upgrade, only the app's own services do.

## Both changes ship together in 0.45.0

0.45.0 waits until the platform accepts service variables in every workspace. Ty Hogarth, who leads the platform work, has [a pull request](https://github.com/prisma/pdp-control-plane/pull/6562) that does this. It ships in the same `prisma` release as the `prisma project variable` commands, which the missing-variable message prints for every group. That release depends on the Composer packages, so Composer merges first.

Two draft pull requests from November, [prisma/composer#450](https://github.com/prisma/composer/pull/450) and [prisma/composer#451](https://github.com/prisma/composer/pull/451), cover part of this. Their tests and much of their code can be reused, but neither can merge as it is:

- The first, the check before a deploy, calls a route that no longer exists.
- The second, sending configuration with the deployment, leaves out template Services and sends every old name each time. It also patches a third-party package for creating deployments that Composer has since replaced with its own code.

[Ty's spec](https://github.com/prisma/pdp-control-plane/pull/5916) asks Composer to check each service's variables before a deploy, as well as the branch's. This design checks only the branch, because a value set on one service would be missing on every new branch. We still need to tell him.

## Recorded decisions this changes

- **[Template Services read their configuration from the environment](../../../docs/design/90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md):** template variables are stored on each service instead of in the project. Composer stops writing markers, and no longer refuses to deploy when the user, or Prisma Cloud itself, has set the same name on the branch. It still checks for old markers, as described above.
- **[An app declares its platform variables in its root](../../../docs/design/90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md):** the check asks the platform what the branch receives instead of looking up each variable, and no longer suggests a branch override. That record also expected the check to read each service if the platform added service variables, which this design does not do.
- **[The input document travels in the artifact](../../../docs/design/90-decisions/ADR-0065-a-compute-services-input-document-travels-in-its-artifact.md):** the values that stay variables are now service variables.
- **[How Composer uses the Prisma Cloud resources](../../../docs/design/90-decisions/ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md):** a deployment no longer waits for stored variables or copies them into the values that trigger a replacement.
- **[A node's address is its full path](../../../docs/design/90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md):** Composer's variables are no longer separate resources, so two services' old and new names can no longer clash and that check goes.
- **Local dev ([pipeline](../../../docs/design/90-decisions/ADR-0041-local-dev-runs-the-deploy-pipeline-against-local-providers.md), [dev servers](../../../docs/design/90-decisions/ADR-0056-prisma-dev-runs-a-service-with-its-build-adapters-dev-server.md)):** where a service that runs its artifact gets its configuration.

The glossary needs entries for variable group and service variable, and corrections to platform variable and template variable.

## What this does not cover

- **Passwords in deploy state.** Composer's deploy state holds database passwords and generated keys in plain text today, and still would. Fixing that is separate work, tracked in TML-3816.
- **Giving each template Service only the variables it needs.** Service variables would make it possible, but it is not worth building: an app gets that by moving the Service to code, which is why the template exists.

## Alternatives considered

- **Put Composer's values in the branch's group.** Several branches can share a group, and these values differ for each branch.
- **Print a notice when a user's branch variable has the same name as one Composer sets on a service.** Listing a database in the app already asks for that database, and the user's own variable is unchanged.
- **Fall back to the old lookup if the platform cannot say what a branch receives.** The old lookup gives wrong answers for custom groups, so the deploy fails with the platform's error instead.
