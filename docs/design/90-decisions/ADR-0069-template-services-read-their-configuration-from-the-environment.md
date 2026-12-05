# ADR-0069: A template Service reads its configuration from the environment

## Decision

A template Service, written with `service({ build, start })` in `simpleConfig()`, is the user's own app code, unmodified. It is configured the way it would be on any other platform: through environment variables, such as `API_URL` and `WEB_URL`, the URLs of the app's Services. This is a scoped exception to the principle "No globals — all dependencies are injected". The principle governs code written with Composer's model. It applies to a template Service once the user moves it to code with `appRoot()` and `compute()`, where typed clients replace the variables.

## Reasoning

The template exists for apps that do not use Composer's model yet. Their code reads `process.env`, and asking them to adopt service nodes and typed clients before their first deploy would defeat the purpose of the template. The principle's reason, that typed, injected dependencies keep wiring checkable and free of discovery, applies to code that has a service node to inject into. A template Service has none.

## How Composer writes the variables

Each URL variable is a `url-variable` node that `simpleConfig()` provisions beside the Service, before the Services. Its lowering writes two project rows: the URL row (`API_URL`), whose value is the Service's endpoint domain, and a marker row, `COMPOSER__OWNS_API_URL`, written first and holding the Service's address. The compute node kind knows nothing about them.

Project variables reach every deployment of the project; there is no per-service scope, which is why every Service sees every URL. A project row reaches only the deployments created after it (PRO-211), so every deployment of the lowering waits for every project row the lowering writes and is replaced when one changes. That is a general rule of the target, not a template rule: a descriptor that writes a project row registers it with the lowering's project rows, and a row registered after a deployment has read them fails the deploy.

### Ownership of rows outside `COMPOSER_`

These are the first rows Composer writes outside the `COMPOSER_` namespace, which [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) and [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md) treat as the proof that a row is Composer's. For a URL row the name proves nothing, since a user could set `API_URL` themselves, so the marker row stands in for the namespace:

- The deploy preflight refuses, before any change, a URL row that exists with no marker beside it, and prints the command that deletes it.
- Both rows are declared with adoption on, like Composer's `COMPOSER_` rows, so a deploy that resumes after an interruption takes over the rows it already wrote.
- They declare no former ID, because no earlier release wrote them.
- The marker key starts with `COMPOSER__`. Every key `composerKey` derives starts with `COMPOSER_` and a letter or digit, so the marker cannot collide with a service's own rows.

The check is weaker than the namespace. It runs at preflight and adoption happens at apply, so a user row created between the two is adopted and overwritten. A user who deletes Composer's URL row and sets their own while the marker remains passes the check, and their row is adopted too. Both need a user to change the project's variables during or after a deploy, and the guide states them.

When the user moves to code, nothing writes the URL rows any more, and the next deploy deletes both rows. If the code reads one of them as a platform variable (`variable({ name: 'API_URL' })`), that deploy would delete a row the service reads, and the preflight's check that platform variables are set would pass, because Composer's row still holds a value. So the preflight also refuses a platform variable the app reads when its marker row exists and no URL variable in the graph writes it. The user deploys once without reading the variable, or deletes both rows, then sets their own.

## Consequences

- The framework writes the `<ENTRY>_URL` variables only for template Services, never for Services written in code.
- Moving to code keeps every address; the variables stop being written and the next deploy deletes them, unless the code reads one as a platform variable, which the preflight refuses.
- Composer refuses to write over a URL variable it did not write, within the limits above.
- The preflight reads one more row for each platform variable that is set, to look for its marker.

## Alternatives considered

- **No exception: template Services get no URLs.** Rejected: two Services that cannot find each other are not a usable app.
- **Inject the URLs through a client library.** Rejected: it requires changing the user's code, which the template exists to avoid.

## Related

- [`../01-principles/architectural-principles.md`](../01-principles/architectural-principles.md) — "No globals — all dependencies are injected".
- [ADR-0005](ADR-0005-users-build-the-framework-assembles.md) — its amendment covers how template Services are built.
