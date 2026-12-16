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

### The values differ for each branch and each service

The URL of `shop.web`'s database on the branch `pr-42` is of no use to another service or another branch. A variable stored on the branch reaches every service of the branch, so `shop.web` could read the database password and the service keys of `shop.auth`. Stored on the service, it reaches that service only.

Storing values on a preview branch also needs a branch override, a variable that replaces the group's value on one branch. The platform is removing overrides. A variable group is the place for values that several branches share, which these are not.

The variables of the branch are then the user's alone. If the user has set `DATABASE_URL` there and the app also has a template database whose URL its Services read as `DATABASE_URL`, the Services use the app's database and the user's variable stays as it was. Composer overwrites nothing, so it has no reason to stop the deploy.

### A changed value creates a new deployment

The platform accepts service variables only in the request that creates a deployment. So Composer records a salted fingerprint of the values it sent, and replaces the deployment when the fingerprint differs or when there is none. An update would keep the running deployment, and the new value would never reach the platform. An unchanged deploy has the same fingerprint and replaces nothing.

The values are the Deployment resource's `variables`, separate from its `triggers`. The triggers hold only the time each platform variable that the service reads was last changed, because the platform never returns a value. A missing fingerprint of the triggers is recorded without replacing the deployment, which would be wrong for values that must be sent.

### A value the app no longer needs is removed

The platform keeps a service variable until a request sets it to `null`. An old key left behind would keep working: a service that provides streams refuses to start without a key, so with a leftover one it would start and go on accepting calls after its last caller had been removed from the app.

When Composer creates a deployment, it lists what is stored on the service and sends `null` for each variable that it set before and does not set now. It recognises its own variables in two ways:

- A `COMPOSER_` variable by its prefix, which apps cannot use for a variable they declare.
- A template variable by a list of names in deploy state. Its name proves nothing, because the user can set `API_URL` on the service too.

Every other variable on the service is left alone, and so is everything on the branch.

The list is a resource of its own, `PrismaCloud.TemplateVariableNames`, one for each service. After a deployment succeeded, the list starts from the names that deployment was created with. After one that failed, it starts from the list saved before it, because the platform stores the variables before the deployment starts. The names about to be sent are added, and the list is saved before the request. It is worked out before Alchemy, the deploy engine, plans the deploy, because applying the plan marks a deployment as being replaced, and a success then looks the same as a failure.

A removal alone does not replace a deployment. The names that may be removed are not part of the fingerprint, so dropping a value replaces the deployment once, and the next deploy replaces nothing.

### The platform stores at most 50 variables on a service

Composer counts the variables it is about to set for each service and stops the deploy with the service's address and the count before it changes any resource. `prisma dev` has no such limit and does not check.

### `prisma dev` gives a service its variables the same way

A service that runs its artifact gets its variables from its local `Deployment`. A service that runs a dev server has no deployment ([`prisma dev` runs a service with its build adapter's dev server](ADR-0056-prisma-dev-runs-a-service-with-its-build-adapters-dev-server.md)), so its variables are written to the local target's `env.json`. The template variables are written there once for the whole app. If each service wrote them, removing one service would delete them for all.

### An environment deployed by an earlier release moves on its next deploy

Earlier releases stored these values as overrides on a preview branch, and in the `production` group for production. No deployment they created has a fingerprint of its variables, so the next deploy replaces each one once and then deletes the old values, which deploy state lists by the platform's ID. It deletes them once every new deployment is live and does not wait for the old deployments to stop, because each deployment has its own copy. A deployment with open connections can take longer to stop than Composer waits, and the old values would otherwise stay until a later deploy.

An older Composer has no provider for the list of names, so it stops while planning and changes no service. That is why every service has the list, also one with no template variables.

## Consequences

- A service no longer receives the configuration of the other services in its environment. It still receives every variable the user sets for the branch.
- A service on the same branch that the app does not deploy no longer receives the app's template variables.
- A deploy that stops between two services leaves the environment working, and the next one finishes it.
- If a deployment fails to start after the platform removed variables, the deployment that is serving keeps its own copy. Redeploying it from the Console would start it without them, so the failure says to run `prisma deploy` again first.
- If a deploy removes a template variable and then fails, and the user sets a variable with that name on the service before the next deploy, the next deploy deletes it. Composer cannot tell the two apart from what the platform reports.
- The values are still in deploy state in plain text, because Alchemy stores a resource's props as given.

## Alternatives considered

- **Store the values on the branch**, as overrides on a preview and in the `production` group on production, and make each deployment wait for them. Every service received every other service's keys and passwords, a marker variable beside each template variable had to record that Composer wrote it, and the platform is removing overrides.
- **Put the values in the branch's variable group.** Several branches can share a group, and these values differ for each branch.
- **Send `null` for every name Composer has ever set.** A user who later sets a variable with one of those names would lose it on the next deploy.
- **Treat the values as `triggers`.** A deployment with no recorded triggers is updated, not replaced, so the first values would never be sent.
- **Stop the deploy, or print a notice, when the user has set a template variable's name on the branch.** The app's own entry already says which value its Services use, and the user's variable is unchanged.
- **Give each template Service only the variables it reads.** Composer does not know which ones its code reads, so it would have to be told, and existing apps would receive less than they do now.

## Related

- [The input document travels in the artifact](ADR-0065-a-compute-services-input-document-travels-in-its-artifact.md), so it is not one of these variables.
- [An app declares its platform variables in its root](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md): the variables the user sets.
- [How Composer uses the Prisma Cloud resources](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md), and [why it has its own copy of them](ADR-0071-composer-owns-its-prisma-cloud-resources.md).
- [How an app becomes Prisma Cloud resources](../05-prisma-cloud/alchemy-lowering.md).
