# Deferred

## Align `@prisma/composer/control`'s result names with the CLI's

`devUrl` returns `DevUrl.state` and `devStop` returns `DevStopped.app` as a string, while `prisma dev url --json` says `status` and `prisma dev stop --json` says `app: { name }`. The emulator listing (`EmulatorInstance.state` in `@internal/dev-emulators`) has the same split with `prisma emulator list`. This slice renamed the fields in the commands only, because the control types are public and renaming them is a breaking change of the programmatic surface that the slice did not set out to make. Until they are aligned, a script that moves from the CLI to `@prisma/composer/control` meets two names for one field. Rename the control types to the CLI's names in a release that lists the change, and drop the projections in `dev-url.ts`, `dev-stop.ts` and `emulator-list.ts`.

## `prisma dev`'s promised `endpoint` events after it restarts itself

`prisma dev` promises `endpoint` events, so a script running it in the background learns each node's URL. When the app changes so that `dev` must restart (a node added, `prisma.config.ts` edited), `dev` runs itself again as a child process, and under `--json` the engine sends a child's stdout to stderr, so the restarted session's `endpoint` events never reach the script's stdout. That is exactly when a script most needs the new node's URL. Today the guide tells it to use `prisma dev url`. To keep the promise, the supervisor could relay the child's endpoints to its own stream, for example from a file beside the restart file, as the restart request already travels.

## Remove the engine override, and move the ORM pin to the ORM release on engine 0.12.1

Done in the pull request that moves Composer to Prisma ORM 8.0.0-rc.29 (branch `chore/orm-rc29-engine-0-12-1`). It removes the root `@prisma/cli-engine` override, pins every `@prisma/orm-*` package at the ORM release on engine 0.12.1, and moves the workspace's `prisma` host to a build on engine 0.12.1, with root overrides that point the host's ORM packages at the same pin. It stays a draft until ORM 8.0.0-rc.29 is published; its description lists what changes then. After it merges, `pnpm check:orm-engine` passes, and the Composer release can follow.

## The end-to-end scripts read one output form once prisma's `deploy` wrapper streams

Composer's `deploy` declares `streams: true`, but prisma-cli's `prisma deploy` wrapper declares its own output form, and in prisma 8.0.0-rc.43 it prints one envelope. So `scripts/e2e-first-deploy.ts` and `scripts/deploy-list-check.ts` accept both a bare envelope and a `result` event. ADR 0008 counts a change of output form as breaking, so the wrapper's form is prisma-cli's decision. Once a prisma release whose wrapper streams is pinned here, the scripts read only the `result` event.

## The run report and the envelope name an internal error differently

For a bug in Composer or an extension, the run report's `failure.code` is `DEPLOY.UNEXPECTED`, while the engine's envelope says `CLI.INTERNAL_ERROR`; when the report also cannot be written, the envelope does not say so. `docs/guides/deploying.md` documents both. Writing the engine's code into the report would need Composer to know how the engine settles a thrown error, which it does not today. Worth revisiting with prisma-cli if a reader needs the two to match.
