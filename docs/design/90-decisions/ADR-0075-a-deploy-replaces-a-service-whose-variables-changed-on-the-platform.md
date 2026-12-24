# ADR-0075: A deploy replaces a service whose variables changed on the platform

## Decision

A template app prints `process.env.GREETING`. The user sets the variable on Prisma Cloud and deploys the same code again:

```sh
prisma project variable add GREETING=hello --group production
prisma deploy
```

The platform copies the variables into a deployment when it creates it, so only a new deployment gets `GREETING`. The deploy therefore asks the platform which variables each service would receive now, compares them with the ones its deployment was created with, and replaces the deployment when they differ.

Which of the variables count depends on how the app is written:

| App | Variables that count for a service |
| --- | --- |
| A template app: `config()` with a list of Services, or the same app written out as files | Every variable the service receives |
| An app in Composer code | The ones the service reads through its input, and the ones set on the service itself |

In an app in Composer code, a change to any other variable replaces nothing. There is no option, command or output for this.

## Reasoning

**A changed variable must not keep its old value without a word.** Before this decision a template app kept the old value after a deploy that said it had succeeded, unless the config declared the variable. When the change replaced a leaked key, the old key stayed in use.

**A template Service may read any variable.** It is the user's own unmodified code and reads its configuration from `process.env`. Composer cannot know which variables it reads, so a change to one that Composer sets already replaces every Service ([ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md)). The same holds for the variables the user sets.

**Code written with Composer's model reads its input, and nothing else.** That is the principle [No globals — all dependencies are injected](../01-principles/architectural-principles.md#no-globals--all-dependencies-are-injected). The app declares a platform variable once, in its root, and passes it to the input of the services that need it, so Composer knows the readers and replaces exactly those ([ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)). `prisma dev` follows the same principle: a service that runs its built artifact gets only the variables its input points at.

**A variable set on one service counts for that service in both kinds of app.** Setting it in the Console creates a new deployment that has the value. Without this rule the next deploy would find nothing changed and put the deployment it has on record back into service, without the value.

**The platform's list per service covers every way a value can change.** `GET /v1/services/{id}/variables` returns the name of each variable the service would receive, when it last changed and where it comes from, never its value. A variable that was added, changed or removed shows up, whether in the group, as a branch override or on the service itself. So does a branch that starts to receive another group.

## How a deploy compares

Composer keeps a fingerprint of the names and times of the variables that count with the deployment. Two kinds never count:

- **The ones Composer sets or is about to remove.** Another fingerprint covers their values ([ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md)), and the platform gives them a new time at every deployment.
- **The ones Prisma Cloud manages itself.** No user sets them, and rewriting one with the same value would replace the deployment for nothing.

Composer reads the list just before it creates a deployment. If the user changes a variable between the two, the next deploy replaces the deployment once more, and no change is missed. A deploy that keeps the deployment keeps its fingerprint.

When no fingerprint is recorded, as on the first deploy with the release that adds it, Composer cannot know what the deployment received, so it replaces it. The exception is a service in an app in Composer code that reads no platform variable through its input and has none set on it: it is left alone, because there is nothing to compare. That includes the servers of Composer's own modules.

When the list of a service cannot be read, the deploy stops before it changes anything. The exception is a new service, or one whose last deployment failed: its list is first read when its deployment is created, and other resources may have changed by then.

`prisma dev` stores nothing on a platform, so it compares a keyed hash of each value that a service reads through its input ([ADR-0058](ADR-0058-prisma-dev-reads-secrets-from-the-app-secrets-and-never-invents-them.md)).

## Consequences

- In an app in Composer code, a service that reads a variable only from `process.env` keeps the old value, and the deploy does not say so. The app has to declare the variable and pass it to that service.
- A variable that was removed from a service before the first deploy with this release can stay in its deployment, when the exception for a missing fingerprint applies. Nothing on the service shows that it was ever there. The next new deployment of the service drops it.
- Setting a variable again to the value it had counts as a change, because Composer sees only the time.
- A template Service can be replaced once more on the deploy after one that dropped a value. The user has `DATABASE_URL` in the group, and the app drops the database entry whose value hid it. The list is read before the create removes Composer's value, so the fingerprint does not hold the user's `DATABASE_URL`, and the next deploy sees it as new. The same happens when an environment last deployed by 0.44.0 or earlier drops an entry in the deploy that upgrades Composer, because the old value is still on the branch when the list is read. After that one extra deployment nothing is replaced, and no Service keeps an old value.
- Planning a deploy makes a request for each service, except a new one or one whose last deployment failed.
- For now, a variable that a left-out `.env` file had set counts for its service too ([ADR-0074](ADR-0074-assembly-leaves-env-files-out-of-the-bundle.md)).

## Alternatives considered

- **Replace every service for a variable that no service reads through its input, in an app in Composer code too.** Rejected for the principle: Composer would support reading global configuration in code that must not do it. The variable would also work once deployed and be missing under `prisma dev`. And every such change would replace the servers of Composer's modules, which never read it.
- **Compare the variables of the branch, which the check before the deploy already reads.** Composer did this for the variables that services read through their input. It misses a variable set on one service.
- **Print a message that the running version lacks the value.** For a template app it tells the user about a problem that the deploy can fix. For an app in Composer code, Composer cannot tell whether any code reads the variable.

## Related

- [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md): platform variables, and who reads them.
- [ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md): template Services.
- [ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md): the variables Composer sets.
- [deploying.md](../../guides/deploying.md#changing-a-variable) and [alchemy-lowering.md](../05-prisma-cloud/alchemy-lowering.md).
