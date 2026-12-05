# ADR-0069: A template Service reads its configuration from the environment

## Decision

A Service written with `service({ build, start })` in `simpleConfig()` is the user's own app code, unmodified. It is configured the way it would be on any other platform: through environment variables, such as `API_URL` and `WEB_URL`, the URLs of the app's Services. This is a scoped exception to the principle "No globals — all dependencies are injected". The principle governs code written with Composer's model. It applies to a template Service once the user moves it to code with `appRoot()` and `compute()`, where typed clients replace the variables.

## Reasoning

The template exists for apps that do not use Composer's model yet. Their code reads `process.env`, and asking them to adopt service nodes and typed clients before their first deploy would defeat the purpose of the template. The principle's reason, that typed, injected dependencies keep wiring checkable and free of discovery, applies to code that has a service node to inject into. A template Service has none.

## Consequences

- The framework writes the `<ENTRY>_URL` variables only for template Services, never for Services written in code.
- Moving to code keeps every address, so the variables stop being declared and the next deploy removes them.
- Composer still never overwrites a variable the user set (see the deploy guide).

## Alternatives considered

- **No exception: template Services get no URLs.** Rejected: two Services that cannot find each other are not a usable app.
- **Inject the URLs through a client library.** Rejected: it requires changing the user's code, which the template exists to avoid.

## Related

- [`../01-principles/architectural-principles.md`](../01-principles/architectural-principles.md) — "No globals — all dependencies are injected".
- [ADR-0005](ADR-0005-users-build-the-framework-assembles.md) — its amendment covers how template Services are built.
