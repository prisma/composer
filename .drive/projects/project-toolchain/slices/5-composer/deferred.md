# Deferred

## Align `@prisma/composer/control`'s result names with the CLI's

`devUrl` returns `DevUrl.state` and `devStop` returns `DevStopped.app` as a string, while `prisma dev url --json` says `status` and `prisma dev stop --json` says `app: { name }`. The emulator listing (`EmulatorInstance.state` in `@internal/dev-emulators`) has the same split with `prisma emulator list`. This slice renamed the fields in the commands only, because the control types are public and renaming them is a breaking change of the programmatic surface that the slice did not set out to make. Until they are aligned, a script that moves from the CLI to `@prisma/composer/control` meets two names for one field. Rename the control types to the CLI's names in a release that lists the change, and drop the projections in `dev-url.ts`, `dev-stop.ts` and `emulator-list.ts`.

## `prisma dev`'s promised `endpoint` events after it restarts itself

`prisma dev` promises `endpoint` events, so a script running it in the background learns each node's URL. When the app changes so that `dev` must restart (a node added, `prisma.config.ts` edited), `dev` runs itself again as a child process, and under `--json` the engine sends a child's stdout to stderr, so the restarted session's `endpoint` events never reach the script's stdout. That is exactly when a script most needs the new node's URL. Today the guide tells it to use `prisma dev url`. To keep the promise, the supervisor could relay the child's endpoints to its own stream, for example from a file beside the restart file, as the restart request already travels.

## Remove the engine override, and move the ORM pin to the ORM release on engine 0.11.0

The root `package.json` overrides `@prisma/cli-engine` (today a pkg.pr.new preview, later `0.11.0`) for every package, because the pinned Prisma ORM toolchain (8.0.0-rc.28) still declares engine `0.10.4` as a peer. That lets `main` build and test on 0.11.0 before the ORM release that requires it exists. But an override is not published: a Composer release that works only through it would put two engines, or the wrong one, into its users' installs. Will is holding the ORM, Composer and CLI releases so they go out in that order. So, in one pull request, once the ORM release that requires engine 0.11.0 is out: remove the root override, move every `@prisma/orm-*` pin to that release, and regenerate the lockfile. Until then `pnpm check:orm-engine`, run only by the publish workflow, refuses a Composer release.
