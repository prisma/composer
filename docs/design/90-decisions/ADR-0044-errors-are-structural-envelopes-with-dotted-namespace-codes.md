# ADR-0044: Errors are structural envelopes with dotted namespace codes

Amended by [ADR-0077](ADR-0077-a-deploy-deletes-data-only-when-a-person-names-it.md): `DEPLOY.LIVE_DATA_AT_RISK` joins the registry. The `deploy` operation also raises `CLI.CONSENT_REQUIRED`, a code of the CLI engine, because the engine's code means exactly this and exits 2. The other `CLI.*` codes a `prisma deploy` can end with, `CLI.CONSENT_UNUSED`, `CLI.PROMPT_INVALID` and `CLI.PROMPT_CANCELLED`, are the engine's own and pass through. `CLI` is not a Composer namespace.

Amended: a converge failure reason carries the structured error a provider failed with, and every place a converge failure is reported renders it in the engine's diagnostic layout. Its code may belong to another product, such as Prisma ORM's `MIGRATION.POLICY_MISMATCH`; such a code is not a Composer namespace and is not in the registry below.

Amended by [ADR-0068](ADR-0068-destroy-runs-alchemy-in-process.md): `destroy` has no Alchemy child either, so no command passes a child's exit status through, and `DEPLOY.ALCHEMY_BIN_MISSING`, `DEPLOY.NODE_MISSING` and `DEPLOY.STACK_WRITE_FAILED` are retired.

Amended by [ADR-0067](ADR-0067-prisma-dev-converges-in-a-worker-thread.md): `prisma dev` has no Alchemy child. A dev converge that failed or could not start is `DEV.CONVERGE_FAILED`, which carries the tag and message of each error the engine failed with when the engine failed, and the child exit-status passthrough applies to `destroy` only.

Amended 2026-12-15: `DEPLOY.PLATFORM_VARIABLE_UNSET` and `DEPLOY.REPORT_UNWRITABLE` join the registry. A deploy stopped by a signal returns its `DEPLOY.INTERRUPTED` failure, and `prisma deploy` reports `CLI.ABORTED` with it in `diagnostics`, exit 130 or 143. The run report (the `--report` file) carries a failure in the CLI engine's diagnostic shape, always with the docs link the engine would give its code. `DEV.STOP_FAILED` joins the registry too. `prisma deploy` declares one more exit status, 4: it deployed, but the run report could not be written.

## The shape of a failure, end to end

The site that detects a failure builds the complete error, because it is the only place that knows the context:

```ts
// @internal/assemble — a raise site
if (!descriptor) {
  throw new AssembleError('ASSEMBLE.DESCRIPTOR_MISSING', `No deploy descriptor for "${address}"`, {
    why: `Extension "${extensionName}" declares no descriptor for this service kind.`,
    fix: 'Add a deploy descriptor to the extension, or remove the service from the graph.',
    meta: { address },
  });
}
```

Every in-process consumer — the CLI's own adapters, a host driving `@prisma/composer/control` — branches on exactly two fields, for every operation (a `Result` never crosses a process boundary; CI and other out-of-process consumers see the rendered envelope on stderr and the exit code instead):

```ts
const result = await deploy(options);
if (!result.ok) {
  switch (result.failure.code) {
    case 'ASSEMBLE.DESCRIPTOR_MISSING': /* actionable: fix the extension */
    case 'DEPS.EXECUTOR_UNLOADABLE': /* actionable: fix the install */
    default: /* render the envelope; exit 2 */
  }
}
```

Between the two snippets a structured error changes only by redaction (see Decision). A foreign error (a rejecting build, a throwing extension hook) is wrapped exactly once, at the site that understands it, into a structured error carrying the original as `cause`.

## Decision

Composer uses the shared CLI error foundation (prisma/prisma's ADR 239 / ADR 245 lineage), carried in `@internal/foundation`:

- Every user-surfaced failure is a **`CliStructuredError`**: `code` is a dotted `NAMESPACE.SUBCODE` string, `message` is the summary, and the optional `why`/`fix`/`where`/`meta`/`docsUrl` fields complete the envelope (`toEnvelope()` serializes it). The namespace prefix is the error's category; there is no separate `domain` field.
- **Errors are structured at their origin; there are no catch-all codes.** A library type meant to surface (core's `LoadError`, assemble's `AssembleError`, a config-evaluation failure, an I/O failure the tool can name) is a structured error where it is raised. Site-specific wraps of foreign causes (an extension hook, an adapter, the environment) are legal and attach the original as `cause`; boundary fallbacks like "pipeline failed" are banned.
- **Between origin and consumer, a structured error changes in one way only**: the operation redacts every known secret from its summary, `why`, `fix` and `meta`, and drops its cause, which holds the same text unredacted ([ADR-0029](ADR-0029-a-secret-is-an-environment-sourced-value-the-framework-never-stores.md)). The code, severity, `where` and docs link stay as raised at the origin. A converge failure reason (see Consequences) is not the error itself but a plain-data copy of what the engine failed with, so this rule does not bind it: the copy also drops a `fix` that has next actions, follows the cause chain to its first structured error, and has the deploy engine's own CLI advice replaced by steps that work from Composer, and it is redacted like everything else.
- **Bugs carry no code.** A non-structured error reaching a process boundary is by definition a bug: the CLI prints `Error: <message>` plus a report hint and exits 1. `InternalError` marks known invariants; nothing maps bugs onto the user-facing taxonomy. Its message is redacted like any other output.
- **Recognition is structural, never nominal.** `CliStructuredError.is()` duck-types on `name`/`code`/`toEnvelope`, so copies of the class in different packages and processes interoperate. Subclasses (`LoadError`, `AssembleError`) must not override `name`. A redacted error is a plain `CliStructuredError` with the original's code, so a consumer branches on `code`, never on the subclass.
- **Operation results ride one discriminator: `ok`.** The `./control` operations return the shared `Result` shape, `{ ok: true, value } | { ok: false, failure }`, with `CliStructuredError` as the failure. Bespoke per-operation outcome enums are banned; the success payload's type carries the operation-specific shape. A `Result` is in-process only (frozen, getter-backed; not JSON-serializable).

## The closed namespace list

Namespaces are closed and concern-shaped; each has one owning module (which may delegate). Namespaces raised below the CLI layer are legal: codes are vocabulary, not import edges.

| Namespace | Concern | Owning module (delegates) |
| --- | --- | --- |
| `CONFIG` | shape and coverage of the `deploy` section of prisma.config.ts, its adapters, and the refused old config file | composer-config.ts (family/section.ts, pipeline.ts, validate-coverage.ts, app-configuration.ts) |
| `COMPOSE` | topology loading: entry, root node, graph shape, naming | pipeline.ts (load-entry.ts, core's graph modules) |
| `ASSEMBLE` | assembling each service's deploy artifact | `@internal/assemble`'s assemble-services.ts |
| `DEPLOY` | target selection, environment, containers, preflight, engine, teardown, generated files | operations/execute-deploy-destroy.ts (validate-environment.ts, run-alchemy.ts, alchemy-bin.ts) |
| `DEV` | local dev pipeline and session, and the commands on the app it recorded | operations/execute-dev.ts (core/control/local-target.ts, operations/execute-dev-current.ts, `@internal/dev-emulators`) |
| `LOG` | log attach and tail | operations/execute-log.ts |
| `DEPS` | the consumer's installed dependency tree | operations/shared.ts, operations/execute-deploy-destroy.ts |

Closed subcode registry:

- `CONFIG` — SECTION_MISSING, FIELD_INVALID, FIELD_UNKNOWN, FIELD_RETIRED, FILE_MISSING, FILE_RETIRED, EXTENSION_DUPLICATE, EXTENSION_MISSING, DESCRIPTOR_MISSING, DESCRIPTOR_KIND_MISMATCH, ENTRY_MISSING, APP_AND_ENTRY, APP_MISMATCH, SECTION_TWICE, ADAPTER_FAILED, ADAPTER_INVALID, SECRET_AS_PLAIN_VALUE *(EXPORT_INVALID, PATH_MISMATCH and EVALUATION_FAILED retired by [ADR-0049](ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md))*. ENTRY_MISSING: neither `app` nor `entry` in the `deploy` section, nor `--entry`, or the operation's `entry` input, names the app. ADAPTER_FAILED: a config or secrets adapter threw or rejected; its message is redacted. ADAPTER_INVALID: an adapter returned something other than an object of values, or a secrets adapter returned a value that is not text. SECRET_AS_PLAIN_VALUE: a plain value Load read would contain a known secret, a value under a secrets key the graph names; `deploy` raises it before anything is created, `destroy` and `prisma dev` before they write the app configuration file. The error names the field or configuration key and the secrets key, never the value. APP_AND_ENTRY: the `deploy` section sets both `app` and `entry`. SECTION_TWICE: `prisma.config.ts` sets both `deploy` and `composer`, the section's former name. APP_MISMATCH: a programmatic caller handed a section whose `app` names a different app from the one a native import of its `file` holds ([ADR-0049](ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md)).
- `COMPOSE` — ENTRY_UNLOADABLE, ENTRY_EXPORT_INVALID, CONFIG_UNLOADABLE, CONFIG_EXPORT_INVALID, ROOT_NOT_MODULE, NAME_MISSING, GRAPH_INVALID. ENTRY_EXPORT_INVALID: the entry's default export is not the app's root, an app root built with `appRoot()` or a module built with `module()`. ROOT_NOT_MODULE: the entry default-exports a service; the fix provisions the service inside an `appRoot()` root. Both are raised before Load, by every command that loads the entry. CONFIG_UNLOADABLE and CONFIG_EXPORT_INVALID are their counterparts when the root is the section's `app`: the native import of `prisma.config.ts` failed, or its default export has no `deploy` section or its `app` is not an app root.
- `ASSEMBLE` — EXTENSION_MISSING, DESCRIPTOR_MISSING, DESCRIPTOR_KIND_MISMATCH, SERVICE_MISSING, BUILD_FAILED
- `DEPLOY` — FLAG_INVALID, TARGET_CONFLICT, TARGET_MISSING, TARGET_NOT_FOUND, ENVIRONMENT_INVALID, ENVIRONMENT_UNVALIDATABLE, ENVIRONMENT_REQUIRED, CONTAINER_FAILED, PREFLIGHT_FAILED, ENGINE_FAILED, TEARDOWN_FAILED, CONTAINER_REMOVE_FAILED, BUILD_REQUIRED, INTERRUPTED, CONVERGE_RUNNING, WORKER_THREAD, MANAGEMENT_API_URL_CONFLICT, PLATFORM_VARIABLE_UNSET, REPORT_UNWRITABLE, LIVE_DATA_AT_RISK, UNEXPECTED *(STAGE_INVALID, STAGE_UNVALIDATABLE and SCOPE_MISSING retired by [ADR-0059](ADR-0059-a-deployment-environment-is-called-an-environment.md); ALCHEMY_BIN_MISSING, NODE_MISSING and STACK_WRITE_FAILED retired by [ADR-0068](ADR-0068-destroy-runs-alchemy-in-process.md))*. LIVE_DATA_AT_RISK: the plan would delete a database or bucket that the app goes on using, or a Project; nothing was applied, and no flag allows it. ENVIRONMENT_REQUIRED: a `destroy` call names no environment. ENGINE_FAILED: Alchemy failed. `deploy` and `destroy` run Alchemy in process ([ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md), [ADR-0068](ADR-0068-destroy-runs-alchemy-in-process.md)); `prisma deploy` exits 2. INTERRUPTED: the abort signal stopped the plan or apply of a `deploy` or a `destroy`. `prisma deploy` exits 130 (143 for SIGTERM): it ends with the engine's abort, `CLI.ABORTED`, with this code in its `diagnostics`. PLATFORM_VARIABLE_UNSET: a `warn` diagnostic of a deploy that succeeded, one per platform variable with no value that no service needs, with the variable's `name` and `readers` in `meta` and each command that sets it as a next action. REPORT_UNWRITABLE: the run report (the `--report` file) could not be written. When the deploy itself succeeded, it is not a failure: the `deploy` operation returns it as its success's `reportFailure`, and `prisma deploy` completes `ok: true` with its result, its one declared exit code, 4, and this code as an `error` diagnostic, because a script must not treat a live deploy as failed. A deploy that failed keeps its own failure and carries this one as its `reportFailure`, the field a success carries it in, which `prisma deploy` reports beside it in `diagnostics`. UNEXPECTED: a deploy or destroy ended on a defect, an error with no code; it is what the run report and the deploy's record on Prisma Cloud say, while the envelope reports the same run as `CLI.INTERNAL_ERROR` with exit 1, because a defect carries no code (see Decision). It is the one code that marks a defect, and it is never returned. CONVERGE_RUNNING: another in-process converge holds this process's working directory and the reporter variables it sets in the environment. WORKER_THREAD: `deploy` or `destroy` was called from a worker thread with a `cwd` other than the process's working directory, which a worker cannot change. MANAGEMENT_API_URL_CONFLICT: the deploy was given a Management API client, and `PRISMA_API_URL` names another host than the one that client sends to (`PRISMA_MANAGEMENT_API_URL`, or `https://api.prisma.io`). Raised by the Prisma Cloud extension when it resolves the environment's container, for `deploy` and `destroy`, and when it builds its providers or its state store, for `deploy`.
- `DEV` — PLATFORM_UNSUPPORTED, TARGET_UNSUPPORTED, CONTAINER_FAILED, TEARDOWN_FAILED, PREFLIGHT_FAILED, EMULATOR_FAILED, SERVICE_START_FAILED, CONVERGE_FAILED, ATTACH_FAILED, CHANGED_WHILE_STARTING, EMULATORS_DIR_INVALID, EMULATOR_UNREACHABLE, SERVICE_READY_TIMEOUT_INVALID, NOT_STARTED_HERE, ADDRESS_UNKNOWN, NOT_RUNNING, INTERRUPTED, CONVERGE_RUNNING, WORKER_THREAD, ENVIRONMENT_WRITE_FAILED, STOP_FAILED *(STACK_WRITE_FAILED retired by [ADR-0067](ADR-0067-prisma-dev-converges-in-a-worker-thread.md): `prisma dev` writes no stack file)*. CONVERGE_FAILED: a dev converge failed or could not start. When the engine failed, it carries the tag and message of each error the engine failed with. It is also raised, with no engine errors, when a rebuild finds a root input field the root did not pass on at start. CHANGED_WHILE_STARTING: the first converge found the app different from the one dev loaded, by its platform-variable reads, its nodes, a service's build or the section; dev stops what it started, and the `prisma dev` command starts again. An error raised before the converge with a code of its own, such as `COMPOSE.ENTRY_UNLOADABLE`, fails the first converge under that code. INTERRUPTED: the abort signal stopped the first converge. CONVERGE_RUNNING: another converge in this process, a deploy's or a dev session's, holds the working directory. WORKER_THREAD: `dev` was called from a thread that cannot change the process's working directory, with a `cwd` other than that directory; only the main thread can change it. ENVIRONMENT_WRITE_FAILED: the dev environment's folder could not be written. STOP_FAILED: a `prisma dev` that restarted itself failed while a signal stopped it; `prisma dev` ends `ok: false` with 130 or 143. EMULATOR_UNREACHABLE is raised by the emulator client when it cannot connect, so `log` raises it under `DEV` too; for a connection failure it takes the place of SERVICE_START_FAILED, ATTACH_FAILED and `LOG.ATTACH_FAILED`. `devUrl` also raises it when the emulator a node runs on is not running. NOT_STARTED_HERE (no `prisma dev` has recorded an app in the directory) is raised by `devUrl` and `devStop`; ADDRESS_UNKNOWN (the recorded app has no node at that address; the known addresses are listed) and NOT_RUNNING (the node exists but is not running; its state is named, and the reason and fix depend on it) by `devUrl` alone ([ADR-0053](ADR-0053-dev-url-dev-stop-and-emulator-list.md)). Both operations raise EMULATOR_FAILED when the local target fails without a code. `emulator list` fails only with EMULATORS_DIR_INVALID; an emulator it cannot list is a `warn` diagnostic with EMULATOR_UNREACHABLE or EMULATOR_FAILED and the emulator's kind in `meta.emulator`.
- `LOG` — PLATFORM_UNSUPPORTED, ATTACH_FAILED, ADDRESS_UNKNOWN
- `DEPS` — EXECUTOR_UNLOADABLE, EXTENSION_INCOMPATIBLE, CONVERGE_UNRESOLVABLE, CONVERGE_CONTRACT_MISMATCH *(EFFECT_VERSION_CONFLICT retired by [ADR-0049](ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md))*. EXTENSION_INCOMPATIBLE: an installed extension is older than the Composer running the deploy or destroy, so the container it resolved, rebuilt through its own `deserialize`, does not name the environment that was asked for; or, on `deploy`, an extension has `providers` and no `dataResources`. CONVERGE_UNRESOLVABLE: `deploy` cannot load `@prisma/composer/internal/converge` from the app's own install, or that install predates it ([ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md)). CONVERGE_CONTRACT_MISMATCH: the app's `@prisma/composer` speaks another converge contract than the `prisma` CLI's Composer; the message names both contract numbers and both package versions, and the fix says which side to upgrade. Different package versions with the same contract are accepted.

Adding a subcode is an edit to this list; adding a namespace is an edit to this record.

## Exit codes and the human layout

The exit-code convention is the shared one (prisma/prisma's CLI Style Guide), and it governs statuses the CLI itself generates: `0` OK, `1` internal error/bug only, `2` expected failure (usage errors and structured failures alike), `3` user abort, `130`/`143` signals.

No command starts the deploy engine as a child since [ADR-0068](ADR-0068-destroy-runs-alchemy-in-process.md), so no child exit status is passed through. Earlier versions passed the Alchemy child's status through unchanged for `destroy` and `prisma dev`.

Composer's own envelope layout, `render-error.ts`, renders an envelope where Composer prints it itself:

```text
✖ <summary> (<CODE>)
  Why: <why>
  Fix: <fix>
  Where: <path>[:<line>]
```

The CLI engine renders the errors of the commands it runs, `prisma deploy` and `prisma dev` among them, in its diagnostic layout: `✘ [<CODE>] <summary>`, an indented `why:`, one `→` line per next action and an indented `docs:` link. A converge failure reason is printed in that same diagnostic layout, inside the failure's summary, so a provider's error reads the way the engine prints any error.

## Reasoning

The `code` is the machine-branching surface: hosts driving `@prisma/composer/control`, agents, and CI branch on `failure.code` instead of parsing message strings. Structuring at origin keeps every raise site honest (the site that knows the context supplies the why and fix), and banning fallback codes makes an unnamed failure loud (a bug, exit 1) instead of hiding it behind a vague catch-all. Structural recognition is what lets Composer's copy of the foundation interoperate with any other copy of it. Redaction is the one change between origin and consumer, because the origin, often an adapter or the deploy engine, does not know which values are secrets, and the operation does.

## Consequences

- The registry above is the failure taxonomy. A coarse "which stage failed" view is derivable from the namespace prefix; no separate stage discriminant is stored on failures.
- An engine failure carries `meta.reasons`, one per error the engine failed with. A reason holds the tag and message, and, when the error was structured (a dotted code and a message, whichever product raised it), its code, summary, `why`, next actions, docs link, and, as `cause`, the first structured error in its cause chain. The next actions stay data in the shape of the CLI engine's protocol `NextAction` (`kind`, `label`, and `command`, `commands`, `url` or `reason`), so an agent reading `--json` or the `--report` file can tell a command to run from advice; the `→` lines exist only in the rendered text. In the error protocol, `fix` is the prose fallback for next actions, so a reason keeps an error's `fix` only when the error has no next actions. The deploy output, the `prisma dev` rebuild message, the `--report` file and the platform build's error message show the reasons in the engine's diagnostic layout: `[CODE] summary`, `why:`, one `→` line per fix and next action, `docs:`, with a cause indented under its parent. The reasons are not handed to the engine as its `diagnostics`: a diagnostic has no cause, and a reason that is not structured, such as the extension's one line naming the command it ran, has no code, so the reasons' tree would not survive the translation. A reason's fields are plain data and pass through the same redaction as its message. A failure's text is not capped, except the copy a deployment target's reporter sends to a destination with a limit, such as the Prisma Cloud build's 5000-character error message: that copy is shortened by cutting the middle of the longest `why`, so the next actions survive.
- Exit codes distinguish a bug (1) from an expected failure (2); "any nonzero means failure" consumers are unaffected either way.
- A failure's `cause` does not reach a consumer of an operation, because it would carry unredacted text. A converge failure reason's `cause` is not that object: it is plain data copied from it and redacted like the rest of the reason.

## Alternatives considered

- **A separate `domain` field alongside the code**: rejected (as in prisma/prisma's ADR 239): one field fewer, and the namespace carries the same information.
- **Renumbering the Alchemy child-status passthrough onto the 2=failure convention**: rejected: the child's own exit status is information the operator and CI already use.
- **Per-command fallback codes (`*.PIPELINE_FAILED`)**: rejected: a failure worth surfacing gets its own code at its origin.
- **A stored per-operation `kind` discriminant on failures**: rejected: a second vocabulary restating what the namespace prefix and the `ok` discriminator already say.
- **`instanceof` recognition**: rejected: it breaks across duplicated copies, plane splits and JSON boundaries.
- **Never transforming a structured error between origin and consumer**, which this record first said. Rejected for redaction only: an adapter's or the engine's message can hold a secret, and only the operation knows which values are secrets.

## Related

- prisma/prisma's [ADR 239](https://github.com/prisma/prisma/blob/main/docs/architecture%20docs/adrs/ADR%20239%20-%20Errors%20are%20structural%20envelopes%20with%20dotted%20namespace%20codes.md) and [ADR 245](https://github.com/prisma/prisma/blob/main/docs/architecture%20docs/adrs/ADR%20245%20-%20Errors%20are%20structured%20at%20origin%3B%20results%20carry%20one%20ok%20discriminator.md): the parents of this record.
- [ADR-0043](ADR-0043-the-control-subpath-is-the-programmatic-deploy-surface.md): the programmatic surface these failures cross.
- [ADR-0007](ADR-0007-deploy-drives-alchemy-through-a-generated-stack-file.md): the spawned child behind the exit-status exception, for `destroy` and `prisma dev`.
- [ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md): `deploy` runs Alchemy in process, so its failures exit 2.
- [ADR-0029](ADR-0029-a-secret-is-an-environment-sourced-value-the-framework-never-stores.md): what Composer redacts.
