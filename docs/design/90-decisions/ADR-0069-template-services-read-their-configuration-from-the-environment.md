# ADR-0069: A template Service reads its configuration from the environment

## Decision

A template Service, written with `service({ install, build, start })` in `config()`, is the user's own app code, unmodified. It is configured the way it would be on any other platform: through environment variables, such as `API_URL` and `WEB_URL`, the URLs of the app's Services. This is a scoped exception to the principle "No globals — all dependencies are injected". The principle governs code written with Composer's model. It applies to a template Service once the user moves it to code with `appRoot()` and `compute()`, where typed clients replace the variables.

## Reasoning

The template exists for apps that do not use Composer's model yet. Their code reads `process.env`, and asking them to adopt service nodes and typed clients before their first deploy would defeat the purpose of the template. The principle's reason, that typed, injected dependencies keep wiring checkable and free of discovery, applies to code that has a service node to inject into. A template Service has none.

## How Composer writes the variables

Each URL variable is a `url-variable` node that `config()` provisions beside its Service. It writes two project rows: the URL row (`API_URL`), whose value is the Service's full URL with no trailing slash (the platform's endpoint domain, with `https://` added when the platform reports it without a scheme), and a marker row, `COMPOSER__OWNS_API_URL`, written first and holding the Service's address. The compute node kind knows nothing about them.

The Service's provision id is its entry's key unless the entry sets `service({ id })`; the URL variable and its node are always named after the key, so renaming a key that sets `id` keeps the Service and its URL and changes only the variable. The node's id is the key in lower case (`apiUrl` for `api` and for `Api`), like the variable, so a key that changes only its case keeps the node and the variable's rows. The node names its Service by the Service's provision id, `service: 'api'`, and the lowering finds it as the node's sibling (`shop.apiUrl` → `shop.api`). [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md) gives a node one name, its full address, and rejected relative references for `serviceOrigin()`. Neither of the forms it allows works here. A full address (`shop.api`) is wrong under `prisma deploy --name`, which renames the root, as it is for `serviceOrigin()`. A dependency edge from the URL node to the Service would order the URL node after the Service's Deployment, and the rows must exist before it. The sibling id is written only by `config()`, never by a user, so it adds no second way for a user to write an address. The graph has no edge between the two nodes; the link is in the URL node's props.

A URL variable is not a node of the application topology and has no row of its own: its rows are project variables, which ADR-0057 keeps out of the topology. The target's reporter leaves it out, so a template app sends the platform the same topology as the same app written in code. Core still records it in the deploy's list of nodes, with no deployed entities, as it records any resource that creates nothing reportable. So the user sees a `shop.apiUrl` row with nothing deployed in `prisma deploy`'s table and in its `--json` output. Removing it would need a member on core's descriptor that only this node kind uses.

Project variables reach every deployment of the project; there is no per-service scope, which is why every Service sees every URL. A project row reaches only the deployments created after it (PRO-211), so every deployment of the lowering waits for every project row the lowering writes and is replaced when one changes. That is a general rule of the target, recorded in [`alchemy-lowering.md`](../05-prisma-cloud/alchemy-lowering.md), not a template rule. The target declares a lowering's project rows from the graph, all at once, the first time a node asks for them, whether that is a URL variable or a deployment. So the rows exist before every deployment whatever order core lowers the nodes in.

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
- A template app's topology on the platform is the topology of the same app in code.

## Alternatives considered

- **No exception: template Services get no URLs.** Rejected: two Services that cannot find each other are not a usable app.
- **Inject the URLs through a client library.** Rejected: it requires changing the user's code, which the template exists to avoid.

## Related

- [`../01-principles/architectural-principles.md`](../01-principles/architectural-principles.md) — "No globals — all dependencies are injected".
- [ADR-0005](ADR-0005-users-build-the-framework-assembles.md) — its amendment covers how template Services are built.
