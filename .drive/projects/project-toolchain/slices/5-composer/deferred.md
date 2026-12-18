# Deferred

## Align `@prisma/composer/control`'s result names with the CLI's

`devUrl` returns `DevUrl.state` and `devStop` returns `DevStopped.app` as a string, while `prisma dev url --json` says `status` and `prisma dev stop --json` says `app: { name }`. The emulator listing (`EmulatorInstance.state` in `@internal/dev-emulators`) has the same split with `prisma emulator list`. This slice renamed the fields in the commands only, because the control types are public and renaming them is a breaking change of the programmatic surface that the slice did not set out to make. Until they are aligned, a script that moves from the CLI to `@prisma/composer/control` meets two names for one field. Rename the control types to the CLI's names in a release that lists the change, and drop the projections in `dev-url.ts`, `dev-stop.ts` and `emulator-list.ts`.

## `prisma dev`'s promised `endpoint` events after it restarts itself

`prisma dev` promises `endpoint` events, so a script running it in the background learns each node's URL. When the app changes so that `dev` must restart (a node added, `prisma.config.ts` edited), `dev` runs itself again as a child process, and under `--json` the engine sends a child's stdout to stderr, so the restarted session's `endpoint` events never reach the script's stdout. That is exactly when a script most needs the new node's URL. Today the guide tells it to use `prisma dev url`. To keep the promise, the supervisor could relay the child's endpoints to its own stream, for example from a file beside the restart file, as the restart request already travels.

## Report the signatures `db migrate` removes during a deploy

Since ORM 8.0.1-dev.122, `db migrate` removes the signatures of contract spaces the project no longer has, and reports them in `removedSignatures` and `signaturesNotRemoved` on its result. Composer's migrate step (`packages/1-prisma-cloud/1-extensions/target/src/orm-migrate.ts`) reads only the applied count, the policies and the signature, so a deploy says nothing about them while `prisma db migrate` does. Nothing breaks. Pass both through to the deploy's summary so a user sees what a deploy removed or could not remove.

## The end-to-end scripts can now read one output form

Composer's `deploy` declares `streams: true`. In prisma 8.0.0-rc.43, prisma-cli's `prisma deploy` wrapper printed one envelope, so `scripts/e2e-first-deploy.ts` and `scripts/deploy-list-check.ts` accept both a bare envelope and a `result` event. `prisma` 8.0.0-rc.45's wrapper declares `streams: true` (the workspace's host is a later rc.45 dev build), so the scripts can read only the `result` event. Check first that `deploy list --json` streams too before narrowing `parseListed` in `deploy-list-check.ts`, and run both scripts against a real deploy to confirm.

## The run report and the envelope name an internal error differently

For a bug in Composer or an extension, the run report's `failure.code` is `DEPLOY.UNEXPECTED`, while the engine's envelope says `CLI.INTERNAL_ERROR`; when the report also cannot be written, the envelope does not say so. `docs/guides/deploying.md` documents both. Writing the engine's code into the report would need Composer to know how the engine settles a thrown error, which it does not today. Worth revisiting with prisma-cli if a reader needs the two to match.

## The `prisma` release that carries Composer's preview labels records five lowered levels

Composer's commands now declare the `preview` maturity. `prisma` 8.0.0-rc.45, the newest release, lists `dev`, `dev url`, `dev stop`, `deploy list` and `emulator list` as GA, and prisma-cli's `pnpm check:compat` refuses a release that lowers a command's maturity unless `packages/cli/cli-breaks.json` records it. So the `prisma` release that moves to the Composer release with these labels adds five `maturity-lowered` entries there, with `"lastRelease": "8.0.0-rc.45"`. prisma-cli's GA-levels decision (prisma/prisma-cli#472) allows these breaks before 8.0.

## Composer's ORM pin and CI's `prisma` host are dev builds on engine 0.12.5

Composer pins the ORM dev build 8.0.1-dev.122 and engine 0.12.5. CI's `prisma` host is the dev build 8.0.0-rc.45-dev.266, with root overrides pointing its ORM packages at the workspace's pin. The overrides are needed because that `prisma` build depends on ORM 8.0.1-dev.114, which requires engine 0.12.4; without them it would load a second ORM on another engine. Main publishes dev builds as usual, but `pnpm check:orm-engine --release` (run by the publish workflow on a release, and by CI on a release pull request) refuses to release Composer while it pins an ORM dev build, because no `prisma` release can depend on one.

1. When the ORM releases on engine 0.12.5: move the ORM pins and the root ORM overrides to that release, run `pnpm contracts:emit`, and add an upgrade section to `docs/guides/deploying.md` for it, replacing "This version uses 8.0.0-rc.29". The new ORM adds the `db.fullJoin` and `db.rightJoin` capabilities, which change every contract's profile hash. So users upgrade the ORM packages with Composer, run `prisma contract emit`, and sign every database that existed before the upgrade once with `prisma db sign --no-advance-ref` (the ORM's `full-join-capability` upgrade note): deploys still succeed, but `prisma db verify` fails against an unsigned database. The section gives the Composer form of signing, as step 4 of "Upgrading to Prisma ORM 8.0.0-rc.29" does, for each environment and the local dev database. The pgvector section of `docs/guides/building-an-app.md` must also say that an app now declares `extension vector {}` in its contract (the ORM's `application-declares-extensions` upgrade note). Then Composer can release.
2. When `prisma` releases on that Composer: move the catalog's `prisma` to it and remove the root ORM overrides.
