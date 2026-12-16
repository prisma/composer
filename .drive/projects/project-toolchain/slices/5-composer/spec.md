# Slice 5: Composer's six commands follow ADR 0008

The project `project-toolchain` lives in prisma/prisma-cli (`.drive/projects/project-toolchain/plan.md`). Its rules are prisma-cli's ADR 0008, "What a script may depend on". This slice brings Composer's commands in line: `deploy`, `deploy list`, `dev`, `dev url`, `dev stop` and `emulator list`. One pull request in prisma/composer, then a Composer release on `@prisma/cli-engine` 0.12.1 (the slice was built on 0.11.0; no release went out on it before the engine moved).

## At a glance

```jsonc
// prisma deploy list --json, before
{ "result": [ { "address": "shop.db", "kind": "postgres", "platformId": "db_1", "url": null } ] }
// after
{ "result": { "nodes": [ { "address": "shop.db", "kind": "database", "entities": [ { "kind": "postgres-database", "id": "db_1" } ] } ] } }
```

## Chosen design

1. **Engine 0.11.0.** Develop against `https://pkg.pr.new/@prisma/cli-engine@449`; pin the released `0.11.0` before the pull request is ready.
2. **Data lines as fields.** Every `stdout` presentation returns field arrays, which the engine escapes. Composer's `dataLine` helper goes. No output changes.
3. **`deploy`.**
   - Declares `streams: true`. prisma-cli's `prisma deploy` wrapper declares its own output form: in prisma 8.0.0-rc.43 it prints one envelope, so the end-to-end scripts read both forms until the wrapper streams (see `deferred.md`).
   - Result: `{ app: { name }, environment, nodes: [{ address, entities: [{ kind, id, url?, details? }] }], durationMs }`. No `summary` wrapper and no `null`. Entity `kind` is an open set, because the target names it.
   - Platform variables with no value (`findings.unset`) become `warn` diagnostics, one per variable, with a new code registered under ADR-0044. They leave the result.
   - A deploy stopped by a signal returns its `DEPLOY.INTERRUPTED` failure; the engine reports `CLI.ABORTED` with that failure in `diagnostics`, exit 130 or 143. The handler no longer rethrows the signal.
   - A `--report` file that cannot be written is reported with a new code, `DEPLOY.REPORT_UNWRITABLE`. ADR 0008 (amended 2026-12-15) names this case: its exit-code table gives codes 4 to 99 to "a job done with a part a script must know about, such as Composer's `deploy` succeeding but failing to write its `--report` file". When the deploy itself succeeded, the command still completes `ok: true` with its full result, exit 4, and the code as an `error` diagnostic: the app is live, and a script must not read it as a failed deploy, retry it or roll it back, or lose its URLs. A deploy that failed keeps its own error, with the code beside it in `diagnostics`.
   - `deploy` starts no child process (ADR-0066), so `CLI.CHILD_PROCESS_FAILED` does not apply to it. ADR 0008's table names it by mistake; `dev` is Composer's command that starts a child.
4. **The run report, version 3** (the file `--report` writes; "deploy report" already names what a deploy prints). `{ version: 3, outcome, app?: { name }, environment, nodes, failure? }`. `failure` is the deploy's error in the engine's diagnostic shape: `code`, `severity`, `summary`, `nextActions` and `docsUrl` (always: the link the engine would give the code, as the envelope does), and `why`, `where` and `meta` when present. Version 2's `failure.message` becomes `failure.summary`, and `failure.reasons` becomes `failure.meta.reasons`, where the operation's error already carries them.
5. **`deploy list`.** Result `{ nodes: [{ address, kind, entities: [{ kind, id, url? }] }] }`: the platform resources each node deployed to, in the same shape as `deploy`'s entities, so `platformId` and the node's `url` go. A node with nothing on the platform, such as a module, has `entities: []`. A database node's kind is `database`, as in `dev url`, `dev stop` and `emulator list`, not `postgres`.
6. **`dev`.** Built with `defineCommand({ runsUntilStopped: true, maySpawn: true })`, as ADR 0008 names it, so it can declare an output schema and a data-lines reason. Its result is `{}`. It promises the `endpoint` event: a script running `prisma dev` in the background needs each node's URL before the command ends. When a signal stops the restart supervisor, the command settles `ok: true` with 130 or 143; today it settles the child's status, which the engine reports as `CLI.CHILD_PROCESS_FAILED`.
7. **`dev url`, `dev stop`.** `dev url`'s `state` becomes `status`, and `dev stop`'s `app` becomes `app: { name }`, to match prisma-cli's names. They get schemas.
8. **`emulator list`.** An instance's `state` becomes `status`. `url` is left out for an emulator that is not running. `error` leaves the result: an emulator that runs but could not be listed is a `warn` diagnostic with its existing code (`DEV.EMULATOR_UNREACHABLE` or `DEV.EMULATOR_FAILED`) and the emulator's kind in `meta`, and its `instances` is left out because it was not computed. An emulator that is not running has `instances: []`.
9. **Schemas.** Each result, and the run report, gets an arktype type whose JSON Schema is written at build to `@prisma/composer-cli/cli/<command>-output.schema.json` (and `cli/run-report.schema.json`), as the engine does for its own schemas. A type test holds each arktype type equal to the TypeScript type the command returns, and unit tests validate each command's real `--json` result against its schema. Objects accept keys they do not declare. `@prisma/composer-cli` names each command's file in `outputSchema` when it assembles the family.
10. **One declared exit code: `deploy`'s 4**, "Deployed, but the run report could not be written". It earns its code because a script must not treat a live deploy as failed. No Composer failure is one a script would act on differently from the rest, so failures declare none.

## Coherence rationale

Every change is to the output of the same six commands, under one rule set, released together. Splitting it would publish two Composer releases that each break readers.

## Scope

In: the six commands, the report, their schemas, the docs that describe them (`docs/guides/running-locally.md`, `docs/guides/deploying.md`, ADR-0053 and ADR-0044 amendments), and this repository's own readers (`scripts/deploy-list-check.ts`, `scripts/e2e-verify-deploy-list.ts`, `.github/actions/deploy-verify-destroy`).

Out: readers in other repositories (create-prisma, `prisma/cloud-deploy-action`), the names in prisma-cli's `docs/reference/output-names.md`, and the `prisma deploy` wrapper's own schema in prisma-cli. Each is listed below for the project's lead.

## Readers outside this repository

- `prisma/cloud-deploy-action` `summary.mjs` accepts a report only when `app` and `failure` are a string or object or `null`. With version 3 it ignores the report and warns. It needs to accept an absent `app` and `failure` before a `prisma` release carries this Composer.
- create-prisma's report reader requires `version: 2`, and its deploy reader reads `summary`. Slice 6.
- Names, agreed with slice 3b (pippi-32) for prisma-cli's `docs/reference/output-names.md`: `app{name}`, `environment` (Composer's; on Prisma Cloud it maps to a Branch), `nodes`, `address`, `entities`, `kind` (node and entity), `url` (an absolute URI where a node answers, any kind), `status`, `runs`, `stopped`, `emulators`, `running`, `instances`, `labels`, `durationMs`.
- prisma-cli's `createDeployCommand` wraps Composer's `deploy` in its own command with no `exitCodes`. The engine checks exit 4 against the wrapper, finds it undeclared, and ends the run as `CLI.INTERNAL_ERROR`, exit 1, with no result. A `prisma` release that pins this Composer needs the wrapper to declare `exitCodes: composerDeploy.exitCodes` first; prisma-cli's slice 3c (pippi-32) does that. The wrapper's own output form (one envelope in 8.0.0-rc.43, while Composer's command streams) is prisma-cli's decision too.

## Done when

The pull request is merged with its drive code review fixed, and a Composer release on engine 0.12.1 is published.
