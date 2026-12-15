# How an app becomes Prisma Cloud resources

A Composer app is a graph of nodes: services, databases, buckets, and the dependencies between them. To deploy it on Prisma Cloud, the Prisma Cloud target turns that graph into a graph of Alchemy resources, and Alchemy creates, updates and deletes what they describe. This step is called *lowering*.

This document explains what each node becomes, and how the target makes sure that a service starts with the right configuration. The [PDP data model](pdp-data-model.md) describes the platform's side.

## An app is one Project, and each environment is a Branch of it

All of an app's services, databases and buckets live in one Prisma Cloud Project. Each environment is a Branch of that Project: `production` is its default Branch, and any other environment is a Branch with the environment's name ([ADR-0023](../90-decisions/ADR-0023-a-prisma-app-is-one-project-a-stage-is-a-branch.md)).

Sharing a Project has a consequence for secrets. Prisma Cloud gives every service on a Branch all of that Branch's environment variables, so each service in an app can read the variables of the others. Composer puts the service's address in each variable's name, which keeps the names apart but hides nothing. If two services must not see each other's secrets, they belong in different apps.

Composer finds or creates the Project and the Branch before Alchemy runs, and neither is a resource in the Alchemy graph ([ADR-0024](../90-decisions/ADR-0024-a-stage-is-a-deploy-time-environment-resolved-to-project-and-branch.md), [deploy CLI](../10-domains/deploy-cli.md#environments-and-containers)).

## Each node becomes one or more resources

| Node | Main resource | Other resources |
| --- | --- | --- |
| service | App, the service's stable identity and its domain | its EnvironmentVariables, and a Deployment, which is one running version of the code |
| database | Database | a Connection, which holds the credentials, a step that waits until the database answers, and its migration if it has one |
| bucket | Bucket | a BucketAccessKey, which holds the credentials |
| public URL with its own hostname | RoutingUrl, the platform's routing record for the hostname | none |

A module becomes no resource, because it only groups other nodes. Some values, such as the key that lets one service call another, are generated during the deploy. Composer has small resources of its own for those, with nothing behind them on the platform.

A descriptor that must check deploy state before anything is applied reads it through a service the extension supplies to its live providers, with a no-op for `prisma dev`'s, and the descriptor requires that service; the RoutingUrl takeover check (`routing-url-takeover.ts` in the target) is the example.

The resources for Prisma Cloud are Composer's own copy of Alchemy's ([ADR-0071](../90-decisions/ADR-0071-composer-owns-its-prisma-cloud-resources.md)), and their types document what each accepts and returns.

## A resource can be traced back to its node

A node's address, such as `shop.catalog`, is stored on the Project, App, Database, Bucket or RoutingUrl it becomes, as that object's `logicalId`. The app's own address, `shop`, is on the Project. That is how the platform matches what it holds with the nodes of the app. Composer also finds the Project by it on each deploy, and finds the other objects by it if a deploy was interrupted before it recorded them.

Inside Alchemy, the main resource has the node's address as its ID, and the others add their role, as in `shop.catalog.connection`. [ADR-0057](../90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) has the rules for both.

## A service is deployed only after everything it reads exists

Prisma Cloud copies the environment variables into a deployment when the deployment is created, and never updates that copy ([config lifecycle](pdp-data-model.md#the-config-lifecycle--what-is-resolved-when)). A variable written a moment too late is missing from the running service. A service can also fail at startup if a service it calls is not live yet.

Alchemy does not prevent either by itself. It works on resources at the same time unless one uses a value from another, and it ignores the order in which they were declared. So for every wait that matters, the target makes one resource use a value from the other.

Take an app with two services, where the storefront calls the auth service and each has a database:

```mermaid
flowchart LR
  SF[storefront service] -- dependency --> AU[auth service]
  SF -- dependency --> SDB[(storefront db)]
  AU -- dependency --> ADB[(auth db)]
```

It becomes the resources below. Each arrow points from a resource to one that waits for it. The diagram leaves out the variables that Composer sets for every service, such as its port, and the step that waits for each database to answer.

```mermaid
flowchart TB
  subgraph P [Project: shop]
    DBa[(Database shop.authdb)] --> Ca[Connection shop.authdb.connection] -- url --> EVa["EnvironmentVariable(COMPOSER_SHOP_AUTH_DB_URL)"]
    DBs[(Database shop.storefrontdb)] --> Cs[Connection shop.storefrontdb.connection] -- url --> EVs["EnvironmentVariable(COMPOSER_SHOP_STOREFRONT_DB_URL)"]
    Sa[App shop.auth] --> Da[Deployment shop.auth.deployment]
    Ss[App shop.storefront] --> Ds[Deployment shop.storefront.deployment]
    EVa -- written first --> Da
    EVs -- written first --> Ds
    Sa -- domain --> EVu["EnvironmentVariable(COMPOSER_SHOP_STOREFRONT_AUTH_URL)"]
    EVu -- written first --> Ds
    Da -- live first --> Ds
  end
```

The storefront's Deployment waits for its variables and for the auth service to be live. It also waits for its database's migration, if there is one. The target adds these waits for every service, so an app's author never declares them. [ADR-0048](../90-decisions/ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md#the-ordering-edge-rides-the-app-prop) explains how they are attached to the Deployment.

Some variables are not meant for one service in particular. A template app's services read plain variables, such as the URL of another service or of a database, and any of them may read any variable ([ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md)). So every Deployment waits for all of those.

## A service is redeployed only when its code or configuration changes

Because a deployment keeps its copy of the environment variables, a changed value reaches a service only through a new Deployment. Two kinds of change make Alchemy replace a Deployment:

- **The artifact changed.** The artifact holds the service's code and its input document, so a change to either counts ([ADR-0065](../90-decisions/ADR-0065-a-compute-services-input-document-travels-in-its-artifact.md)).
- **An environment variable changed.** The target passes the values to the Deployment as its `triggers`, and Alchemy compares them with the previous deploy's. For a platform variable that the user manages, Composer does not read the value, so it passes the time the variable was last updated.

Otherwise the running Deployment stays, with two exceptions. Alchemy replaces a Deployment that failed, and one with a `triggers` value it cannot know until the deploy is under way, because it cannot tell whether that value changed.

The second exception is why the storefront reads the auth service's URL from its App and not from its Deployment. The App's domain is known before the deploy starts. A Deployment's domain is not, so reading it from there would redeploy the storefront on every deploy.

A new Deployment receives traffic as soon as it is live. Composer has no way to hold one back, or to roll back to an earlier one: to undo a change, deploy the earlier code.

The `triggers` values, secrets included, are stored in the deploy state, and Alchemy does not encrypt them there ([ADR-0048](../90-decisions/ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md#a-deployment-is-replaced-when-its-environment-changes)).

## An app written in code never uses `DATABASE_URL`

Until December 2026, Prisma Cloud set `DATABASE_URL` and `DATABASE_URL_POOLED` by itself for a Project's default database, and older Projects still have them. A service that read one would depend on a database its code never declares, which is what Composer's dependencies exist to prevent.

So Composer creates Projects without a default database, and refuses a platform variable declared under either name. A service gets its database's URL through the dependency it declares.

A template app is the exception. Its code reads plain environment variables, so for a template database named `database`, Composer writes both variables ([ADR-0069](../90-decisions/ADR-0069-template-services-read-their-configuration-from-the-environment.md)).

## Related

- [Core model](../10-domains/core-model.md): how core calls the target to lower each node.
- [Build reporting](build-reporting.md): how a deploy reports the resources it touched.
- [Local dev](../10-domains/local-dev.md): what replaces these resources under `prisma dev`.
