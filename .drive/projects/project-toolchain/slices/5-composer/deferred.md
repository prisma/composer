# Deferred

## Align `@prisma/composer/control`'s result names with the CLI's

`devUrl` returns `DevUrl.state` and `devStop` returns `DevStopped.app` as a string, while `prisma dev url --json` says `status` and `prisma dev stop --json` says `app: { name }`. The emulator listing (`EmulatorInstance.state` in `@internal/dev-emulators`) has the same split with `prisma emulator list`. This slice renamed the fields in the commands only, because the control types are public and renaming them is a breaking change of the programmatic surface that the slice did not set out to make. Until they are aligned, a script that moves from the CLI to `@prisma/composer/control` meets two names for one field. Rename the control types to the CLI's names in a release that lists the change, and drop the projections in `dev-url.ts`, `dev-stop.ts` and `emulator-list.ts`.

## `prisma dev`'s promised `endpoint` events after it restarts itself

`prisma dev` promises `endpoint` events, so a script running it in the background learns each node's URL. When the app changes so that `dev` must restart (a node added, `prisma.config.ts` edited), `dev` runs itself again as a child process, and under `--json` the engine sends a child's stdout to stderr, so the restarted session's `endpoint` events never reach the script's stdout. That is exactly when a script most needs the new node's URL. Today the guide tells it to use `prisma dev url`. To keep the promise, the supervisor could relay the child's endpoints to its own stream, for example from a file beside the restart file, as the restart request already travels.

## Move to the ORM release that requires engine 0.12.5, and to the `prisma` release after it

Composer moved to `@prisma/cli-engine` 0.12.5 before any ORM release required it, so every `@prisma/orm-*` pin is the ORM dev build `8.0.1-dev.122`, the first ORM build that requires 0.12.5. For the same reason the workspace's `prisma` host (the pnpm catalog pin in `pnpm-workspace.yaml`) is the dev build `8.0.0-rc.45-dev.266`, which runs on engine 0.12.5, and five root overrides point the host's `@prisma/orm-*` packages at the workspace's ORM pin. A Composer release can't be cut in this state: `@prisma/composer-prisma-cloud` peers the ORM at its exact pin, so the release would ask users for an ORM dev build. Once the ORM publishes the release that requires engine 0.12.5, move every ORM pin and the five overrides to it, and release Composer. That release needs an upgrade section in the deploying guide, as rc.29 had: the ORM release adds the `db.fullJoin` and `db.rightJoin` capabilities, so every app must run `prisma contract emit` and commit the new profile hash (no storage hash changes), and the ORM's own upgrade instructions from rc.29 apply. Once `prisma` publishes the release that carries that ORM and Composer, move the catalog pin to it and remove the five overrides; `pnpm check:cli-engine-pin` confirms the host then shares the workspace's engine and ORM without them.

## The end-to-end scripts can now read one output form

Composer's `deploy` declares `streams: true`. In prisma 8.0.0-rc.43, prisma-cli's `prisma deploy` wrapper printed one envelope, so `scripts/e2e-first-deploy.ts` and `scripts/deploy-list-check.ts` accept both a bare envelope and a `result` event. The workspace's `prisma` host is now 8.0.0-rc.45, whose wrapper declares `streams: true`, so the scripts can read only the `result` event. Check first that `deploy list --json` streams too before narrowing `parseListed` in `deploy-list-check.ts`, and run both scripts against a real deploy to confirm.

## The run report and the envelope name an internal error differently

For a bug in Composer or an extension, the run report's `failure.code` is `DEPLOY.UNEXPECTED`, while the engine's envelope says `CLI.INTERNAL_ERROR`; when the report also cannot be written, the envelope does not say so. `docs/guides/deploying.md` documents both. Writing the engine's code into the report would need Composer to know how the engine settles a thrown error, which it does not today. Worth revisiting with prisma-cli if a reader needs the two to match.

## The `prisma` release that carries Composer's preview labels records five lowered levels

Composer's commands now declare the `preview` maturity. `prisma` 8.0.0-rc.45, the newest release, lists `dev`, `dev url`, `dev stop`, `deploy list` and `emulator list` as GA, and prisma-cli's `pnpm check:compat` refuses a release that lowers a command's maturity unless `packages/cli/cli-breaks.json` records it. So the `prisma` release that moves to the Composer release with these labels adds five `maturity-lowered` entries there, with `"lastRelease": "8.0.0-rc.45"`. prisma-cli's GA-levels decision (prisma/prisma-cli#472) allows these breaks before 8.0.
