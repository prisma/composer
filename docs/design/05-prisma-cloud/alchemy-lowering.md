# How an app becomes Prisma Cloud resources

A Composer app is a graph of nodes: services, databases, buckets, and the dependencies between them. To deploy it on Prisma Cloud, the Prisma Cloud target turns that graph into a graph of Alchemy resources, and Alchemy creates, updates and deletes what they describe. This step is called *lowering*.

This document explains what each node becomes, and how the target makes sure that a service starts with the right configuration. The [PDP data model](pdp-data-model.md) describes the platform's side.

## An app is one Project, and each environment is a Branch of it

All of an app's services, databases and buckets live in one Prisma Cloud Project. Each environment is a Branch of that Project: `production` is its default Branch, and any other environment is a Branch with the environment's name ([ADR-0023](../90-decisions/ADR-0023-a-prisma-app-is-one-project-a-stage-is-a-branch.md)).

Prisma Cloud gives every service on a Branch all of the variables the user has set for that Branch, so a platform variable that one service needs is visible to the others too. What Composer sets for a service, such as its database's URL, is stored on that service and reaches no other ([ADR-0073](../90-decisions/ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md)). Template Services are the exception: each receives the connection details of every database and bucket in the app. If two services must not see the same platform variable, they belong in different apps.

Composer finds or creates the Project and the Branch before Alchemy runs, and neither is a resource in the Alchemy graph ([ADR-0024](../90-decisions/ADR-0024-a-stage-is-a-deploy-time-environment-resolved-to-project-and-branch.md), [deploy CLI](../10-domains/deploy-cli.md#environments-and-containers)).

## Each node becomes one or more resources

| Node | Main resource | Other resources |
| --- | --- | --- |
| service | App, the service's stable identity and its domain | a Deployment, which is one running version of the code together with the variables Composer sets for it, a list of the names of the variables Composer may have stored on the service, and a ServiceConnection for each database it uses, which fills its variables with the connection string |
| database | Database | a Connection, which holds the credentials the deploy itself uses, a step that waits until the database answers, and its migration if it has one |
| bucket | Bucket | a BucketAccessKey, which holds the credentials |
| public URL with its own hostname | RoutingUrl, the platform's routing record for the hostname | none |

A module becomes no resource, because it only groups other nodes. Some values, such as the key that lets one service call another, are generated during the deploy. Composer has small resources of its own for those, with nothing behind them on the platform.

A descriptor that must check deploy state before anything is applied reads it through a service the extension supplies to its live providers, with a no-op for `prisma dev`'s, and the descriptor requires that service; the RoutingUrl takeover check (`routing-url-takeover.ts` in the target) is the example. One whose result becomes a resource reads the state directly, as the list of variable names does (`service-variable-names.ts`).

The resources for Prisma Cloud are Composer's own copy of Alchemy's ([ADR-0071](../90-decisions/ADR-0071-composer-owns-its-prisma-cloud-resources.md)), and their types document what each accepts and returns.

## A resource can be traced back to its node

A node's address, such as `shop.catalog`, is stored on the Project, App, Database, Bucket or RoutingUrl it becomes, as that object's `logicalId`. The app's own address, `shop`, is on the Project. That is how the platform matches what it holds with the nodes of the app. Composer also finds the Project by it on each deploy, and finds the other objects by it if a deploy was interrupted before it recorded them.

Inside Alchemy, the main resource has the node's address as its ID, and the others add their role, as in `shop.catalog.connection`. [ADR-0057](../90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) has the rules for both.

## A service is deployed only after everything it reads exists

Prisma Cloud gives a deployment its variables when the deployment is created, and never updates them ([config lifecycle](pdp-data-model.md#the-config-lifecycle--what-is-resolved-when)). Composer sends the ones it sets in that same request, so each value has to be known by then. The platform fills in the ones that hold a database's URL, from the service's Connection to that database, so the Connection has to exist by then ([ADR-0075](../90-decisions/ADR-0075-a-service-gets-its-database-urls-through-a-connection-of-its-own.md)). A service can also fail at startup if a service it calls is not live yet.

Alchemy does not prevent either by itself. It works on resources at the same time unless one uses a value from another, and it ignores the order in which they were declared. So for every wait that matters, the target makes one resource use a value from the other.

Take an app with two services, where the storefront calls the auth service and each has a database:

```mermaid
flowchart LR
  SF[storefront service] -- dependency --> AU[auth service]
  SF -- dependency --> SDB[(storefront db)]
  AU -- dependency --> ADB[(auth db)]
```

It becomes the resources below. Each arrow points from a resource to one that waits for it. The label on an arrow is the value that the second resource uses. The diagram leaves out each database's own Connection, the step that waits for the database to answer, and the list of names.

```mermaid
flowchart TB
  subgraph P [Project: shop]
    DBa[(Database shop.authdb)] --> Ca[ServiceConnection shop.auth.connection.shop.authdb]
    DBs[(Database shop.storefrontdb)] --> Cs[ServiceConnection shop.storefront.connection.shop.storefrontdb]
    Sa --> Ca
    Ss --> Cs
    Sa[App shop.auth] --> Da[Deployment shop.auth.deployment]
    Ss[App shop.storefront] --> Ds[Deployment shop.storefront.deployment]
    Ca -- its ID --> Da
    Cs -- its ID --> Ds
    Sa -- COMPOSER_SHOP_STOREFRONT_AUTH_URL --> Ds
    Da -- live first --> Ds
  end
```

The storefront's Deployment waits for the values of its variables and for the auth service to be live. It also waits for its database's migration, if there is one. The target adds these waits for every service, so an app's author never declares them. [ADR-0048](../90-decisions/ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md#the-ordering-edge-rides-the-app-prop) explains how they are attached to the Deployment.

A template app's services read plain variables, such as the URL of another service or of a database, and any of them may read any variable ([ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md)). So each of their Deployments carries all of those, and waits for the migration of every database they describe.

## A service is redeployed only when its code or configuration changes

Because a deployment keeps the variables it was created with, a changed value reaches a service only through a new Deployment. Two kinds of change make Alchemy replace a Deployment:

- **The artifact changed.** The artifact holds the service's code and its input document, so a change to either counts ([ADR-0065](../90-decisions/ADR-0065-a-compute-services-input-document-travels-in-its-artifact.md)).
- **A variable changed.** The Deployment records a fingerprint of the values Composer sent, its `variables`, and the next deploy compares them. For a platform variable that the user manages, Composer does not read the value, so it compares the time the variable was last updated, which it passes as one of the Deployment's `triggers`. The ID of each of the service's Connections to a database is a trigger too.

Otherwise the running Deployment stays, with two exceptions. Alchemy replaces a Deployment that failed, and one with a value it cannot know until the deploy is under way, because it cannot tell whether that value changed.

The second exception is why the storefront reads the auth service's URL from its App and not from its Deployment. The App's domain is known before the deploy starts. A Deployment's domain is not, so reading it from there would redeploy the storefront on every deploy.

A new Deployment receives traffic as soon as it is live. Composer has no way to hold one back, or to roll back to an earlier one: to undo a change, deploy the earlier code.

The values in `variables`, secrets included, are stored in the deploy state, and Alchemy does not encrypt them there ([ADR-0048](../90-decisions/ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md#a-deployment-is-replaced-when-its-environment-changes)).

## A variable the app no longer needs is removed from its service

This section is about the variables Composer sends. For the ones a Connection fills, the Deployment that no longer needs them removes them, and the Connection and its key are deleted at the end of the deploy ([ADR-0075](../90-decisions/ADR-0075-a-service-gets-its-database-urls-through-a-connection-of-its-own.md)).

The platform keeps a service's variables until a deployment removes them. When Composer creates a Deployment, it removes what it set earlier and does not set now. It leaves every other variable alone.

The user can store variables on a service too, so deploy state holds a list of the names that Composer may have stored on each one: the resource `<address>.service-variable-names`. A `COMPOSER_` variable is also recognised by its prefix, so an old key is removed even when that list is lost. `prisma dev` has no such list, because nothing outlives a local deployment. [ADR-0073](../90-decisions/ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md) explains how the list stays right when a deployment fails.

Releases before 0.45.0 stored the variables on the Branch, each as an `EnvironmentVariable` resource. No deploy declares one any more, so the next deploy of such an environment deletes them. When old deploy state is read, the dependency of each on the Deployments that used it is dropped, so deleting them does not wait for an old Deployment to stop.

## An app written in code never uses `DATABASE_URL`

Until December 2026, Prisma Cloud set `DATABASE_URL` and `DATABASE_URL_POOLED` by itself for a Project's default database, and older Projects still have them. A service that read one would depend on a database its code never declares, which is what Composer's dependencies exist to prevent.

So Composer creates Projects without a default database, and refuses a platform variable declared under either name. A service gets its database's URL through the dependency it declares.

A template app is the exception. Its code reads plain environment variables, so for a template database named `database`, Composer sets both variables on each service ([ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md)).

## Related

- [Core model](../10-domains/core-model.md): how core calls the target to lower each node.
- [Build reporting](build-reporting.md): how a deploy reports the resources it touched.
- [Local dev](../10-domains/local-dev.md): what replaces these resources under `prisma dev`.
