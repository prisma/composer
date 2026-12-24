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
| A template app: `config()` with a list of Services, or the same app that a tool wrote out as files with `urlVariable()` | Every variable the service receives |
| An app written in code: its root is built with `appRoot()` and its services with `compute()` | The ones the service reads through its input, and the ones set on the service itself |

In an app written in code, a change to any other variable replaces nothing. There is no option, command or output for this.

## Reasoning

**A template app must not keep an old value after a deploy that says it succeeded.** Before this decision a template app kept the old value after a deploy that said it had succeeded, unless the config declared the variable. When the change replaced a leaked key, the old key stayed in use.

**A template Service may read any variable.** It is the user's own unmodified code and reads its configuration from `process.env`. Composer cannot know which variables it reads, so a change to one that Composer sets already replaces every Service ([ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md)). The same holds for the variables the user sets.

**Code written with Composer's model reads its input, and nothing else.** That is the principle [No globals — all dependencies are injected](../01-principles/architectural-principles.md#no-globals--all-dependencies-are-injected). The app declares a platform variable once, in its root, and passes it to the input of the services that need it, so Composer knows the readers and replaces exactly those ([ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)). `prisma dev` follows the same principle: a service that runs its built artifact gets only the variables its input points at.

**A variable set on one service counts for that service in both kinds of app.** Setting it in the Console creates a new deployment that has the value. Without this rule the next deploy would find nothing changed and put the deployment it has on record back into service, without the value.

**The platform's list per service covers every way a value can change.** `GET /v1/services/{id}/variables` returns the name of each variable the service would receive, when it last changed and where it comes from, never its value. A variable that was added, changed or removed shows up, whether in the group, as a branch override or on the service itself. So does a branch that starts to receive another group.

## How a deploy compares

Composer keeps a fingerprint of the names and times of the variables that count with the deployment. Two kinds never count:

- **The ones Composer sets or is about to remove.** Another fingerprint covers their values ([ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md)), and the platform gives them a new time at every deployment.
- **The ones Prisma Cloud manages itself.** No user sets them, and rewriting one with the same value would replace the deployment for nothing.

A deploy reads the list twice. While planning, it reads the list of every service that has a usable deployment on record, and when that fails, the deploy stops before it changes anything. Just before it creates a deployment, it reads the service's list again and records the fingerprint from that. When this second read fails, other resources may have changed already. For a new service, or one whose last deployment failed, it is the only read.

So if the user changes a variable between the second read and the create, the next deploy replaces the deployment once more, and no change is missed. A deploy that keeps the deployment keeps its fingerprint.

When no fingerprint is recorded, as on the first deploy with the release that adds it, Composer cannot know what the deployment received, so it replaces it. The exception is a service in an app written in code that reads no platform variable through its input and has none set on it: it is left alone, because there is nothing to compare. That includes the servers of Composer's own modules.

`prisma dev` stores nothing on a platform, so it compares a keyed hash of each value that a service reads through its input ([ADR-0058](ADR-0058-prisma-dev-reads-secrets-from-the-app-secrets-and-never-invents-them.md)).

## Consequences

- In an app written in code, a change to a variable that a service reads only from `process.env` does not replace that service. It keeps the old value, even after the user removed the variable, until something else gives it a new deployment, such as changed code, and the deploy does not say so. The app has to declare the variable and pass it to that service.
- A variable that the user removed from one service in the Console can come back on the first deploy with this release. The Console gives the service a new deployment without the variable. When that service has nothing to compare and its code did not change, the deploy puts the deployment it has on record, which still has the variable, back into service. Earlier releases did the same on every deploy. A new deployment of the service ends it.
- A Next.js app with no start script and no Composer code that fixes its build ID (`generateBuildId`), and so builds the same output every time, is not redeployed for a changed variable alone: Composer cannot tell the `module.ts` that is generated for it from code its author wrote. Without a fixed build ID every build differs, so each deploy that builds the app creates a new deployment with the current variables.
- Setting a variable again to the value it had counts as a change, because Composer sees only the time.
- A template Service can be replaced once more on the deploy after one that dropped a value. The user has `DATABASE_URL` in the group, and the app drops the database entry whose value hid it. The list is read before the create removes Composer's value, so the fingerprint does not hold the user's `DATABASE_URL`, and the next deploy sees it as new. The same happens when an environment last deployed by 0.44.0 or earlier drops an entry in the deploy that upgrades Composer, because the old value is still on the branch when the list is read. After that one extra deployment nothing is replaced, and no Service keeps an old value.
- Planning a deploy makes a request for each service, except a new one or one whose last deployment failed. Each deployment it creates makes one more.

## Alternatives considered

- **Replace every service for a variable that no service reads through its input, in an app written in code too.** Rejected for the principle: Composer would support reading global configuration in code that must not do it. And every such change would replace the servers of Composer's modules, which never read it.
- **Compare the variables of the branch, which the check before the deploy already reads.** Composer did this for the variables that services read through their input. It misses a variable set on one service.
- **Print a message that the running version lacks the value.** For a template app it tells the user about a problem that the deploy can fix. For an app written in code it could help, but Composer cannot tell whether the code reads the variable. A list of every variable that no input reads would name all the ones the app does not use, on every deploy, and people stop reading such a list ([ADR-0074](ADR-0074-assembly-leaves-env-files-out-of-the-bundle.md)). A useful message needs a design of its own, so it is deferred and not rejected.

## Related

- [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md): platform variables, and who reads them.
- [ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md): template Services.
- [ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md): the variables Composer sets.
- [deploying.md](../../guides/deploying.md#changing-a-variable) and [alchemy-lowering.md](../05-prisma-cloud/alchemy-lowering.md).
