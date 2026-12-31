# ADR-0075: A service gets its database URLs through a Connection of its own

## Decision

For each database that a service uses, Composer creates a Connection on Prisma Cloud that belongs to that service. The Connection names the service's variables that hold the database's connection string, and Prisma Cloud fills them. Composer no longer sends a connection string with a deployment.

```jsonc
// POST /v1/connections, for the template Service shop.web and the database shop.database
{
  "databaseId": "db_…",
  "serviceId": "app_…",
  "name": "shop.web-3f9c0a7be214",
  "variables": [
    { "key": "DATABASE_URL", "endpoint": "direct" },
    { "key": "DATABASE_URL_POOLED", "endpoint": "pooled" }
  ],
  "replaceVariables": true,
  "redeploy": false
}
```

The app does not change. The variables keep their names and the service reads them as before. For a service written in code the variable is `COMPOSER_SHOP_AUTH_DB_URL` and the like, always with the direct string.

In a deploy, the resource is `Prisma.ServiceConnection`, with the ID `<service address>.connection.<database address>`. It is created after the service and the database, and before the service's deployment.

The database keeps the Connection it had, which belongs to no service. The deploy itself uses that one, to wait until the database answers and to migrate it. `prisma dev` has no Connections of this kind and still gives each service its values directly.

## Reasoning

### Prisma Cloud has to know which service uses which database

A connection string that Composer copies into a service is only text to the platform. It cannot show which services use a database, or refuse to delete a database that a service still uses. A Connection with a service says both.

Each service also gets a key of its own. A key can then be replaced for one service, and a service that leaves the app takes its key with it.

### A deployment does not name the variables a Connection fills

Prisma Cloud fills the variables, and it refuses a deployment request that sets or removes one of them. So Composer leaves these names out of the request, out of the values it removes, and out of the list of names in deploy state ([ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md)). They still count towards the 50 variables a service may have.

A deployment keeps the values it was created with, so the ID of each Connection is one of the Deployment's `triggers`. A new Connection gives the service a new deployment. An unchanged one gives none.

### Only Composer creates deployments

The platform can redeploy a service by itself when a Connection is made or deleted. Composer turns that off with `redeploy: false`. Deploy state records which deployment must be live, and every deploy makes that one live again. A deployment made by the platform would be undone by the next deploy, and would start before the rest of the app is ready.

### A Connection is replaced, never changed

When the database or the variables change, Composer creates a new Connection and deletes the old one at the end of the deploy. The deployment that is serving uses the old key until the new one is live.

The new Connection takes the variables over from the old one, which keeps its key and has no variables any more. Composer names the Connections it may take them from, in `replaceConnectionIds`. It lists only those it made itself, which it knows by their name: the service's address and 12 characters of the resource's instance ID. A Connection that somebody made in Console is never on the list, so the platform refuses the deploy and says which Connection has the variable.

When a database leaves the app, no new Connection takes the variables over. The request that creates the next deployment removes them, with the same `replaceConnectionIds`. Alchemy deletes the Connection after that, and then the database. The deployment that is serving has a key that works until the end, also when the new one does not start.

### No connection string is stored

Deploy state holds the IDs of the Connection, the service and the database, and nothing secret. Composer never needs the string, because the platform fills the variables.

This also means that nothing has to be recovered. If the response to a create is lost, the next deploy finds the Connection by its exact name. It keeps it when it connects the same database and variables, and makes another one otherwise.

### An environment deployed by an earlier release moves on its next deploy

The variables are stored on the service as plain text there. The Connection replaces them in the request that creates it, because of `replaceVariables`, so there is no moment without a value. Each service that uses a database gets one new deployment. The databases and their data stay as they are. If the deploy stops partway, the running deployment has its own copy of the old values, and the next deploy continues.

An older Composer has no provider for `Prisma.ServiceConnection`. It stops while planning and changes nothing, as with the list of names in ADR-0073.

## Consequences

- Prisma Cloud shows which services use a database, and refuses to delete the database while one does.
- Every template Service is connected to every template database, because every one receives every template variable.
- A database that two services use has three keys: one for each service, and the one for the deploy.
- An unchanged deploy asks the platform for the Connections of each service, once or twice for each database it uses.
- A Connection that a user deletes is made again by the next deploy, with a new deployment.
- A service with a number of variables close to 50 can be refused when one deploy both adds a database and drops other variables. The Connection adds its variables before the deployment removes the others.
- The connection string of the database's own Connection is still in deploy state, in plain text.

## Alternatives considered

- **Give the database's existing Connection to the service.** A database can have several services, and the deploy needs a key before any service has one.
- **Let the platform redeploy the service when the Connection changes.** Deploy state would not know the deployment, and a deploy with several changes would start the service more than once.
- **Delete the old Connection before the new deployment is live.** The deployment that is serving would lose its database, and would not get it back if the new one failed to start.
- **Take a variable over from any Connection.** A Connection somebody made by hand would lose its variables without a word.
- **Keep sending the string with the deployment, and record the Connection beside it.** The platform would hold the value twice, and replacing the key of the Connection would not change what the service uses.

## Related

- [Composer stores the variables it sets on the service they belong to](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md): all the other variables Composer sets.
- [Template Services read their configuration from the environment](ADR-0069-template-services-read-their-configuration-from-the-environment.md).
- [Composer owns its Prisma Cloud resources](ADR-0071-composer-owns-its-prisma-cloud-resources.md).
- [How an app becomes Prisma Cloud resources](../05-prisma-cloud/alchemy-lowering.md).
