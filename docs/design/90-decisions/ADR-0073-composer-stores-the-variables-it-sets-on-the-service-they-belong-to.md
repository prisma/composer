# ADR-0073: Composer stores the variables it sets on the service they belong to, and nothing on the branch

## Decision

When Composer deploys a service to Prisma Cloud, it sends the variables it sets for that service in the request that creates the service's deployment. The platform stores them on that service. Composer stores no variable on the branch or in a variable group.

```jsonc
// POST /v1/services/{serviceId}/deployments, for the template Service shop.web
{
  "portMapping": { "http": 3000 },
  "variables": {
    "COMPOSER_SHOP_WEB_PORT": "3000",
    "API_URL": "https://…",
    "DATABASE_URL": "postgres://…",
    "UPLOADS_BUCKET": null // set by an earlier deploy, and no longer part of the app
  }
}
```

A variable stored on one service is a **service variable**. The platform gives a deployment the variables of its branch together with the service variables of its own service, and the service variable is used when both have the same name.

Composer sets two kinds. A `COMPOSER_` variable holds what Composer's own code reads when the service starts, such as the service's port or the URL of its database. A template variable, such as `API_URL`, is what a template Service's unmodified code reads ([a template Service reads its configuration from the environment](ADR-0069-template-services-read-their-configuration-from-the-environment.md)). The user sets every other variable.

## Reasoning

### Why the service is the place for each kind

**A `COMPOSER_` variable belongs to one service.** The URL of `shop.web`'s database on the branch `pr-42` is of no use to another service or another branch. A variable stored on the branch reaches every service of the branch, so `shop.web` could read the database password and the service keys of `shop.auth`. Stored on the service, it reaches that service only.

**A template variable is the same for every Service of the app, but differs for each branch.** Nothing on the platform fits that better than the service. A variable group holds values that several branches share. Storing a value on one preview branch needs a branch override, a variable that replaces the group's value there, and the platform is removing overrides. So Composer stores a copy of every template variable on every template Service. This does not keep the Services' credentials apart: each one still receives every template database's password and every template bucket's access key, because Composer does not know which of them its code reads.

The variables of the branch are then the user's alone. If the user has set `DATABASE_URL` there and the app also has a template database whose URL its Services read as `DATABASE_URL`, the Services use the app's database and the user's variable stays as it was. Composer overwrites nothing, so it has no reason to stop the deploy.

### A changed value creates a new deployment

The platform accepts service variables only in the request that creates a deployment. So Composer records a salted fingerprint of the values it sent, and replaces the deployment when the fingerprint differs or when there is none. An update would keep the running deployment, and the new value would never reach the platform. An unchanged deploy has the same fingerprint and replaces nothing.

### A variable the user changes creates a new deployment too

The user runs `prisma project variable add GREETING=hello --group production` and deploys the same code again. The running deployment has the variables it was created with, so only a new one gets `GREETING`.

So a deploy asks the platform which variables each service would receive now, with `GET /v1/services/{id}/variables`. The answer has each variable's name, the time it last changed and where it comes from, never its value. Composer keeps a second fingerprint with the deployment, of these names and times, and replaces the deployment when it differs. A variable that was added, changed or removed counts, whether in the group, by a branch override or on the service itself. So does a branch that starts to receive another group.

Which services a change replaces depends on who is known to read the variable:

- **One or more services read it through their input.** Those services are replaced and the others are not. [An app declares its platform variables](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md) so that Composer knows the readers, and that decision stands.
- **No service reads it through its input.** Every service is replaced. Code can read any variable from `process.env`, and Composer cannot see which code does. A template Service reads all its configuration that way ([ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md)), and so does code that was not written with Composer's model in mind.
- **It is set on one service.** That service is replaced, whichever service declares the name.
- **A `.env` file that was left out of a service's bundle had set it.** That service is replaced too, even when only other services declare the variable ([ADR-0074](ADR-0074-assembly-leaves-env-files-out-of-the-bundle.md)).

Two kinds of variable are left out of the fingerprint. The ones Composer sets or is about to remove are covered above, and the platform gives them a new time at every deployment. The ones Prisma Cloud manages itself are not set by any user, and rewriting one with the same value would replace the deployment for nothing.

Composer reads the list just before it creates a deployment. If the user changes a variable between the two, the next deploy replaces the deployment once more, and no change is missed. A deploy that keeps the deployment keeps its fingerprint. When none is recorded, Composer cannot know what the deployment received, so it replaces it. When the list of a service cannot be read, the deploy stops before it changes anything. The exception is a new service, or one whose last deployment failed: its list is first read when its deployment is created, and other resources may have changed by then.

`prisma dev` stores nothing on a platform, so it compares a keyed hash of each value a service declares ([ADR-0058](ADR-0058-prisma-dev-reads-secrets-from-the-app-secrets-and-never-invents-them.md)).

### A value the app no longer needs is removed

The platform keeps a service variable until a request sets it to `null`. An old key left behind would keep working: a service that provides streams refuses to start without a key, so with a leftover one it would start and go on accepting calls after its last caller had been removed from the app.

When Composer creates a deployment, it asks the platform what is stored on the service and sends `null` for each variable that is Composer's and that it does not set now. It knows its own variables in two ways:

- **A list in deploy state**, one for each service, of the names of all the variables that Composer may have stored there. A template variable can only be recognised this way, because the user can set `API_URL` on the service too.
- **The prefix `COMPOSER_`**, which an app cannot use for a variable it declares. It also works when Composer's record of the service is gone. If a destroy deletes the record and the platform then refuses to delete the service, the next deploy of the app uses that service again with an empty list. The prefix still finds the old keys on it.

Every other variable on the service is left alone, and so is everything on the branch.

After a deployment succeeded, the list starts from the names that deployment was created with. After one that failed, it starts from the list saved before it, because the platform stores the variables before the deployment starts. The names about to be sent are added, and the list is saved before the request. It is worked out before Alchemy, the deploy engine, plans the deploy, because applying the plan marks a deployment as being replaced, and a success then looks the same as a failure.

After several failed deploys in a row the list holds the names of all of them, and the next success starts it again from its own. The list can grow past 50 names without harm, because only the names that are stored are sent.

The list is a resource of its own, `PrismaCloud.ServiceVariableNames`, one for each service. That is what stops an older Composer from deploying the environment, as described below. Deploy state keeps the type's name, so it cannot be renamed after a release. `prisma dev` has no list, because nothing outlives a local deployment.

A removal alone does not replace a deployment. The names that may be removed are not part of the fingerprint, so dropping a value replaces the deployment once. The next deploy replaces nothing, unless the dropped value had hidden a variable of the user, as described under Consequences.

### The platform stores at most 50 variables on a service

Composer counts the variables it is about to set for each service and stops the deploy with the service's address and the count before it changes any resource. `prisma dev` has no such limit and does not check.

The platform counts more than that. A request may hold at most 50 entries, removals included, and after it the service may have at most 50 variables, including those the user added to it. Composer does not count these, so the platform can still refuse a deployment partway through a deploy, after other resources have changed, and it refuses every retry in the same way. An app that replaces more variables at once than one request can hold, such as a large template app that moves to code, has one way out, and it can interrupt the service. The user can delete the old variables from the service in Console. Console then redeploys the running code without them, and the service runs like that until the next deploy succeeds. Splitting the change over two deploys is no alternative, because it would mean removing databases and buckets, which deletes their data. The platform would need to stop counting removals. Counting everything before the deploy changes anything would need a request for each service before Alchemy starts.

### `prisma dev` gives a service its variables the same way

A service that runs its artifact gets its variables from its local `Deployment`. A service that runs a dev server has no deployment ([`prisma dev` runs a service with its build adapter's dev server](ADR-0056-prisma-dev-runs-a-service-with-its-build-adapters-dev-server.md)), so its variables are written to the local target's `env.json`. The template variables are written there once for the whole app. If each service wrote them, removing one service would delete them for all.

### An environment deployed by an earlier release moves on its next deploy

Earlier releases stored these values as overrides on a preview branch, and in the `production` group for production. No deployment they created has a fingerprint of its variables, so the next deploy replaces each one once and then deletes the old values, which deploy state lists by the platform's ID. It deletes them once every new deployment is live and does not wait for the old deployments to stop, because each deployment has its own copy. A deployment with open connections can take longer to stop than Composer waits, and the old values would otherwise stay until a later deploy.

An older Composer must not deploy the environment afterwards. It would store its values on the branch, where each service's own variables hide them, so its changes would not reach the services. It has no provider for the list of names, so it stops while planning and changes no service.

## Consequences

- A service written in code no longer receives the configuration of the other services in its environment. A template Service still receives every template variable of the app, including every database password. Both still receive every variable the user sets for the branch.
- A service on the same branch that the app does not deploy no longer receives the app's template variables.
- A deploy that stops between two services leaves the environment working, and the next one finishes it.
- If a deployment fails to start after the platform removed variables, the deployment that is serving keeps its own copy. Redeploying it from the Console would start it without them. So the error says to deploy the service successfully first, and every failed deploy repeats it until one succeeds.
- If a deploy removes a variable and then fails, and the user sets a variable with that name on the service before the next deploy, the next deploy deletes it. Composer cannot tell the two apart from what the platform reports.
- A user's variable on the service can be deleted without Composer ever having replaced it. The user has `DATABASE_URL` on the service, and the app adds a database entry that uses the same name. That deploy fails before it sends the service's variables, for example because the database's migration fails. The app drops the entry again. `DATABASE_URL` is on the list by then, so the next deploy deletes the user's variable. If the deploy in between had succeeded, it would have replaced the value anyway.
- A variable that a user adds to a service by hand under a name that starts with `COMPOSER_` is deleted when the service next gets a new deployment.
- When a destroy deletes Composer's record of a service and not the service, the template variables stored on it stay there after the next deploy, unless the app sets them again. Their names could be the user's, so Composer does not guess.
- The values are still in deploy state in plain text, because Alchemy stores a resource's props as given.
- The first deploy with the release that adds the second fingerprint replaces every service's deployment once.
- When service A declares a variable and service B reads it from `process.env` without declaring it, a change replaces A only, and B keeps the old value. The app has to pass the variable to B's input too.
- Setting a variable again to the value it had counts as a change, because Composer sees only the time.
- When the app starts or stops declaring a variable that the platform already has, the services that do not declare it are replaced once too, because the names they leave out changed.
- A service can be replaced once more on the deploy after one that dropped a value. The user has `DATABASE_URL` in the group, and the app drops the database entry whose value hid it. The list is read before the create removes Composer's value, so the fingerprint does not hold the user's `DATABASE_URL`, and the next deploy sees it as new. The same happens when an environment last deployed by 0.44.0 or earlier drops an entry in the deploy that upgrades Composer, because the old value is still on the branch when the list is read. After that one extra deployment nothing is replaced, and no service keeps an old value.
- Planning a deploy makes a request for each service, except a new one or one whose last deployment failed.

## Alternatives considered

- **Store the values on the branch**, as overrides on a preview and in the `production` group on production, and make each deployment wait for them. Every service received every other service's keys and passwords, a marker variable beside each template variable had to record that Composer wrote it, and the platform is removing overrides.
- **Put the values in the branch's variable group.** Several branches can share a group, and these values differ for each branch.
- **Send `null` for every name Composer has ever set.** A user who later sets a variable with one of those names would lose it on the next deploy.
- **Send `null` for every name on the list without asking what is stored.** The platform ignores a `null` for a name that is not there, but it counts it. When the platform refuses a deploy, the names that deploy tried to set are on the list although they were never stored. An app with 40 variables that moves to 15 others is refused for 55 entries. If it then goes back to its 40, it would send 15 removals for names that were never stored and be refused again, on every later deploy.
- **Recognise every variable by the list alone, and leave a `COMPOSER_` variable added by hand.** A service whose record is gone would keep its old keys for good, and could go on accepting calls with them.
- **Keep the names only with the deployment, in its own entry in deploy state.** Alchemy saves what a deployment was declared with before it creates it, so this should survive a failed deploy as well, with one resource less. Nothing would then stop an older Composer.
- **Treat the values as `triggers`.** A deployment with no recorded triggers is updated, not replaced, so the first values would never be sent.
- **Stop the deploy, or print a notice, when the user has set a template variable's name on the branch.** The app's own entry already says which value its Services use, and the user's variable is unchanged.
- **Compare the variables of the branch, which the check before the deploy already reads, and pass each time as one of the deployment's `triggers`.** Composer did this for the variables a service declares. It misses a variable set on one service, and one that no service declares.
- **Compare received variables for template apps only.** An app written in code whose service reads an undeclared variable from `process.env` would keep the old value after a deploy that reports success.
- **Replace every service for a declared variable too.** The readers are known, so the others would restart for nothing.
- **Print a message that the running version lacks the value.** It tells the user about a problem that the deploy can fix.
- **Give each template Service only the variables it reads.** Composer does not know which ones its code reads, so it would have to be told, and existing apps would receive less than they do now.

## Related

- [The input document travels in the artifact](ADR-0065-a-compute-services-input-document-travels-in-its-artifact.md), so it is not one of these variables.
- [An app declares its platform variables in its root](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md): the variables the user sets.
- [How Composer uses the Prisma Cloud resources](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md), and [why it has its own copy of them](ADR-0071-composer-owns-its-prisma-cloud-resources.md).
- [How an app becomes Prisma Cloud resources](../05-prisma-cloud/alchemy-lowering.md).
