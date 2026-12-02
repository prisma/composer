# Plan: a deploy runs Prisma ORM's migrate to the database's ref

Status: built; merged in the pull request that carries this plan. Not yet released.

Spec: [spec.md](spec.md). Branch: `tml-3726-deploy-runs-orm-migrate`. Linear: TML-3726 (the ORM's error reaches the user) and TML-3729 (deploys apply and compare database policies).

## Slices

One slice, one pull request, as the spec decides: accepting refs with policies is only safe once every deploy hands the ref to the ORM, and a policy refusal is only readable once the ORM's error reaches the user.

The ORM version update is not in this slice. Composer pins ORM 8.0.0-rc.25, which already has ref policies and `permitPolicyChange` in its control API, so the slice builds on it. What rc.25 lacks is the corrected advice text (prisma/orm#31214), which reaches users when Composer moves to the next ORM release, in the release chain's own pull request. Until then a policy refusal shows rc.25's wording. That is ORM text Composer passes through, and it is better than today, where Composer refuses every ref that declares policies.

## Dispatch plan

Each dispatch runs package-scoped checks only: the test files it touches, typecheck and lint of the packages it changes, through `lockf -t 3600 /Users/Shared/claude-shared/heavy-command.lock`. Integration tests run one file at a time with `bun run test/<file>` from `test/integration`.

### D1. A converge failure carries the provider's structured error to every report

- **Outcome:** a provider that fails with a structured error (code, summary, why, fix, next actions, docs link, and a cause that is itself such an error) has all of it shown in the `prisma deploy` summary, the `prisma dev` rebuild message and the `--report` file, in the shared error layout, with every string redacted. The 1000-character cap is gone from those three. The Prisma Cloud build's error message is shortened to fit its 5000 characters by cutting the middle of the `why`, so the next actions survive.
- **Builds on:** main.
- **Hands to:** D2 a framework reason type with optional structured fields and a cause, rendered everywhere, that a provider error fills without the framework knowing which product it came from.
- **Focus:** framework CLI (`deployment-summary.ts`, `redaction.ts`, the converge and dev paths that build `meta.reasons`), the platform build reporter. Layering: nothing names Prisma ORM.

### D2. The migration step hands the ref to the ORM on every deploy and fails with the ORM's error

- **Outcome:** `targetRef` is required, inside the node's props (so `resolve()` over `environment.name` works), and accepts only a ref name or `@contract`. The migration step runs on every deploy and every `prisma dev` converge, passes the ref to the ORM whole with its policies, never passes `permitPolicyChange`, tells the ORM the command it ran (config path, `--to <targetRef>`, database given explicitly, `{bin}` as `prisma`), retries only connection failures, and fails with one Composer line (`<address>: Composer ran prisma db migrate --to <targetRef> on this database.`) whose cause is the ORM's structured error. On success the step line shows the ORM's summary. `decideMigrationAction`, `isAtTargetRef`, `noPathRefusal`, `TARGET_REF_POLICIES_UNSUPPORTED`, `MIGRATION_PATH_NOT_FOUND` and `RUNNER_FAILED` are gone. Composer's own pre-ORM contract checks stay.
- **Builds on:** D1's reason type.
- **Hands to:** D3 a migration step that reports a change on every deploy.
- **Focus:** `packages/1-prisma-cloud/1-extensions/target/src/` (`orm-postgres.ts`, `orm-migrate.ts`, `orm-migration-resource.ts`, `pg-connection.ts`, `descriptors/orm-postgres.ts`) and their tests.

### D3. An unchanged deploy redeploys no service that uses an ORM database

- **Outcome:** the connection string a service receives comes from the database alone, so the deploy engine knows it while planning. The service's deployment waits for the migration through its `app` prop, the way prisma/composer#446 made a service wait for the services it reads. A deploy with nothing pending runs the migration step and replaces no deployment, and a first deploy still starts each service only after its migration.
- **Builds on:** D2.
- **Hands to:** D4 the full deploy behaviour.
- **Focus:** `descriptors/orm-postgres.ts`, the lowering's deployment wait (`deployment-edge.ts` `appAfter`), plan-level tests like #446's.

### D4. Examples and shared modules declare their targets and name no placeholder database

- **Outcome:** every Composer example, shared module and test fixture that provisions an ORM database sets `targetRef`, and no `prisma.config.ts` sets a placeholder `db.connection`. An app that deploys to environments commits a ref per environment and wires `targetRef` from the environment name, with `@contract` for `dev`. A shared module targets `@contract`, because its migrations ship inside its package and an app cannot add ref files there. Each changed example still type-checks and its tests pass.
- **Builds on:** D2 (required `targetRef`).
- **Hands to:** D5 working examples to document.
- **Focus:** `examples/`, `packages/1-prisma-cloud/2-shared-modules/`, target test fixtures.

### D5. The docs say what the deploy does

- **Outcome:** the decision record changes in [adr-changes.md](adr-changes.md) are applied with their index lines; the deploy and building guides, the `prisma-composer-core-concepts` skill and the local development domain doc describe the required `targetRef`, the migrate on every deploy, the ORM's errors, the owner's manual policy step (with where to find the deployed database's URL, and a new database whose ref declares policies), and the upgrade step for existing apps. The deploy guide and the skill also stop promising the 1000-character cap, and describe what a failure now carries: the engine's errors whole, a structured error's why, next actions and docs link with its cause underneath, the `reasons` field in the `--report` file and on dev's `converge-failed` events, and the Prisma Cloud build's copy shortened to 5000 characters from the middle of the why (review finding D1-3). Nothing names the removed codes.
- **Builds on:** D1–D4.
- **Hands to:** slice done.
- **Focus:** `docs/design/90-decisions/`, `docs/guides/`, `docs/design/10-domains/`, `skills/`.

## Outside this slice

- The ORM version update, after an ORM release that carries prisma/orm#31214 (release chain). Done in the move to ORM 8.0.0-rc.26, branch `compat/orm-main` (2026-12-02).
- The ORM skill's "deploy-first loop" text (`skills/prisma-8/references/migration-model.md` in prisma/orm), in its own ORM pull request.
- The ORM bug where `db migrate` refuses a database already at its target that is off the migration graph.
- prisma/orm#31268: advised commands carry `--db <url>` when the config names no connection.

## Open items

None.
