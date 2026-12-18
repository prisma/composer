# Deferred

## Align `@prisma/composer/control`'s result names with the CLI's

`devUrl` returns `DevUrl.state` and `devStop` returns `DevStopped.app` as a string, while `prisma dev url --json` says `status` and `prisma dev stop --json` says `app: { name }`. The emulator listing (`EmulatorInstance.state` in `@internal/dev-emulators`) has the same split with `prisma emulator list`. This slice renamed the fields in the commands only, because the control types are public and renaming them is a breaking change of the programmatic surface that the slice did not set out to make. Until they are aligned, a script that moves from the CLI to `@prisma/composer/control` meets two names for one field. Rename the control types to the CLI's names in a release that lists the change, and drop the projections in `dev-url.ts`, `dev-stop.ts` and `emulator-list.ts`.

## `prisma dev`'s promised `endpoint` events after it restarts itself

`prisma dev` promises `endpoint` events, so a script running it in the background learns each node's URL. When the app changes so that `dev` must restart (a node added, `prisma.config.ts` edited), `dev` runs itself again as a child process, and under `--json` the engine sends a child's stdout to stderr, so the restarted session's `endpoint` events never reach the script's stdout. That is exactly when a script most needs the new node's URL. Today the guide tells it to use `prisma dev url`. To keep the promise, the supervisor could relay the child's endpoints to its own stream, for example from a file beside the restart file, as the restart request already travels.

## Move to the ORM release that requires engine 0.12.5, and to the `prisma` release after it

Composer moved to `@prisma/cli-engine` 0.12.5 before any ORM release required it, so every `@prisma/orm-*` pin is the ORM dev build `8.0.1-dev.122`, the first ORM build that requires 0.12.5. For the same reason the workspace's `prisma` host (the pnpm catalog pin in `pnpm-workspace.yaml`) is the dev build `8.0.0-rc.45-dev.266`, which runs on engine 0.12.5, and five root overrides point the host's `@prisma/orm-*` packages at the workspace's ORM pin. A Composer release can't be cut in this state: `@prisma/composer-prisma-cloud` peers the ORM at its exact pin, so the release would ask users for an ORM dev build. `pnpm check:orm-engine:release-pr` refuses a release pull request while any installed `@prisma/orm-*` package is a dev build. The overrides exist because `prisma` 8.0.0-rc.45-dev.266 depends on ORM 8.0.1-dev.114, which requires engine 0.12.4; without them the host would load a second ORM on another engine.

Once the ORM publishes the release that requires engine 0.12.5, move every ORM pin and the five overrides to it, and release Composer. That release needs an upgrade section in the deploying guide, as rc.29 had, linking the ORM's published upgrade guide from rc.29:

- The ORM adds the `db.fullJoin` and `db.rightJoin` capabilities to every PostgreSQL capability list, so every contract gets a new profile hash (no storage hash changes). The app runs `prisma contract emit` and commits what it writes.
- After the deploy, each existing database must be signed once with `prisma db sign --no-advance-ref`, because `db migrate` signs for the new profile hash only when it applies a migration, and Composer's deploy does not sign otherwise. That covers every environment and the local dev database, and also signs the auth module's contract space. The rc.29 section of the deploying guide has the same manual step to copy from.
- `docs/guides/building-an-app.md`'s pgvector section must say that an app now declares `extension vector {}` in its contract, as the ORM's application-declared extensions change requires.

Once `prisma` publishes the release that carries that ORM and Composer, move the catalog pin to it and remove the five overrides; `pnpm check:cli-engine-pin` confirms the host then shares the workspace's engine and ORM without them.

## Report the signatures `db migrate` removes during a deploy

Since ORM 8.0.1-dev.122, `db migrate` removes the signatures of contract spaces the project no longer has, and reports them in `removedSignatures` and `signaturesNotRemoved` on its result. Composer's migrate step (`packages/1-prisma-cloud/1-extensions/target/src/orm-migrate.ts`) reads only the applied count, the policies and the signature, so a deploy says nothing about them while `prisma db migrate` does. Nothing breaks. Pass both through to the deploy's summary so a user sees what a deploy removed or could not remove.

## The end-to-end scripts can now read one output form

Composer's `deploy` declares `streams: true`. In prisma 8.0.0-rc.43, prisma-cli's `prisma deploy` wrapper printed one envelope, so `scripts/e2e-first-deploy.ts` and `scripts/deploy-list-check.ts` accept both a bare envelope and a `result` event. `prisma` 8.0.0-rc.45's wrapper declares `streams: true` (the workspace's host is a later rc.45 dev build), so the scripts can read only the `result` event. Check first that `deploy list --json` streams too before narrowing `parseListed` in `deploy-list-check.ts`, and run both scripts against a real deploy to confirm.

## The run report and the envelope name an internal error differently

For a bug in Composer or an extension, the run report's `failure.code` is `DEPLOY.UNEXPECTED`, while the engine's envelope says `CLI.INTERNAL_ERROR`; when the report also cannot be written, the envelope does not say so. `docs/guides/deploying.md` documents both. Writing the engine's code into the report would need Composer to know how the engine settles a thrown error, which it does not today. Worth revisiting with prisma-cli if a reader needs the two to match.

## The `prisma` release that carries Composer's preview labels records five lowered levels

Composer's commands now declare the `preview` maturity. `prisma` 8.0.0-rc.45, the newest release, lists `dev`, `dev url`, `dev stop`, `deploy list` and `emulator list` as GA, and prisma-cli's `pnpm check:compat` refuses a release that lowers a command's maturity unless `packages/cli/cli-breaks.json` records it. So the `prisma` release that moves to the Composer release with these labels adds five `maturity-lowered` entries there, with `"lastRelease": "8.0.0-rc.45"`. prisma-cli's GA-levels decision (prisma/prisma-cli#472) allows these breaks before 8.0.
