# ADR-0072: Composer stays `0.x` until it is GA, then follows Prisma's versioning policy

Amended 2026-12-17: from release 8.0, `prisma` takes the ORM's major and minor version, and its patch number counts its own releases (prisma/prisma-cli's [versioning policy](https://github.com/prisma/prisma-cli/blob/main/docs/oss/versioning.md), built in prisma/prisma-cli#467). Composer stays `0.x` until GA, and from its first GA release takes the same major and minor as the ORM and `prisma`. Until then an application lists Composer, `prisma` and its ORM packages at exact versions, and Composer's commands declare the `preview` maturity. This record said Composer's and `prisma`'s versions had no tie to the ORM's; the sections below now say what replaced that.

Amended 2026-12-22: Composer 0.47.0 names Prisma ORM 8.0.1, a generally available release, so depending on release candidates is no longer a reason Composer is not GA. The other two reasons stand.

## Decision

Prisma Composer is not Generally Available (GA). Its packages stay at `0.x` versions, and any release may break them. From its first GA release, Composer follows the [Prisma versioning and support policy](https://www.prisma.io/docs/versioning-and-support) that Prisma ORM follows, with the public surface this record defines, and takes the ORM's major and minor version, as `prisma` does. Until then, the promises under [Until Composer is GA](#until-composer-is-ga) hold.

```jsonc
// an application's package.json while Composer is 0.x
"@prisma/composer":              "0.43.0",
"@prisma/composer-prisma-cloud": "0.43.0",
// the ORM version Composer 0.43.0 names, on every Prisma ORM package the app lists
"@prisma/orm-postgres":          "8.0.0-rc.28",
"@prisma/orm-framework":         "8.0.0-rc.28",
// … the other platform packages, and pg, @types/pg and temporal-polyfill (ADR-0046)
"prisma":                        "8.0.0-rc.43"  // a prisma release that includes Composer 0.43.0
```

Composer is three packages: `@prisma/composer` (the framework), `@prisma/composer-prisma-cloud` (the Prisma Cloud target) and `@prisma/composer-cli` (the commands the `prisma` CLI mounts). We release them together at one version, so one number names all of Composer; that is a choice, and a release that needs to break it would amend this record.

## Reasoning

### Why Composer is not GA yet

A GA promise says an upgrade within a major needs no change to your code, your files or what the product stored for you. Composer cannot keep that promise today, for reasons outside its own code as well as inside it:

- **It calls platform endpoints that are still experimental.** Deploy state lives behind Prisma Cloud's state API ([ADR-0045](ADR-0045-deploy-state-lives-behind-the-platform-state-api.md)), and platform variables are written through the environment-variable endpoints ([ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)). The platform marks both experimental. It serves one live API to every installed Composer version, so a change there breaks versions users already have, whatever Composer promised.
- **Until 0.47.0, it depended on Prisma ORM release candidates.** `@prisma/composer-prisma-cloud` takes the ORM's database package as a peer dependency at one exact version ([ADR-0046](ADR-0046-the-orm-facade-is-a-peer-dependency.md)). While that version was a release candidate, an ORM upgrade could break Composer's users too.
- **Its surface still changes.** The configuration section, the commands and the stored deploy state have all changed shape across recent releases, and the move of deploy state to the platform state API needed a destroy and redeploy of every environment.

### Why it stays `0.x` until GA, and then takes the ORM's version

From release 8.0, which is published as 8.0.1, `prisma` takes the ORM's major and minor version, and its patch number counts its own releases: `prisma` 8.4.0 is the first to carry ORM 8.4.0, and a `prisma`-only or Composer-only release is 8.4.1. Until then every `prisma` release candidate has its own `8.0.0-rc.N` number. That way an application's range on `prisma` reaches the `prisma` release that carries the ORM its other ranges reach, so one update can move both (prisma/prisma-cli's [versioning policy](https://github.com/prisma/prisma-cli/blob/main/docs/oss/versioning.md); its `release-in-step.md` design note's timing part, which releases the three products together, is what makes the matching `prisma` installable at the same time). From its first GA release Composer takes the same major and minor, for the same reason: an application can then give Composer the same range as its ORM and `prisma` lines.

Before GA, Composer keeps `0.x`. Prisma ORM numbers its unfinished packages `8.3.0-ea.0` under its own major, and Composer could take the same form, as `8.x.y-ea.N`. But under [SemVer](https://semver.org/#spec-item-4), `0.x` already tells a user that any release may break, which is the truth, and no range an application writes on a `0.x` Composer would move it with the ORM anyway, because each Composer release names one exact ORM version. So until GA an application lists Composer, `prisma` and its ORM packages at exact versions, as [What to install together](#until-composer-is-ga) says.

### What GA will cover

The shared policy covers everything a product's reference documentation describes. For Composer, within a major version:

| What | The promise |
| --- | --- |
| The TypeScript API that applications import from `@prisma/composer` and `@prisma/composer-prisma-cloud`, including the operations on `@prisma/composer/control` and the `/testing` subpaths | Code that compiles against one release compiles against every later one, and behaves as the reference documentation says |
| Composer's error codes ([ADR-0044](ADR-0044-errors-are-structural-envelopes-with-dotted-namespace-codes.md)), from the commands and from the operations | A code that one release reports for a failure, every later release reports for it. New codes may appear |
| The `deploy` section of `prisma.config.ts` | A section one release accepts, every later release accepts |
| The commands Composer adds to `prisma` (`deploy`, `deploy list`, `dev`, `dev url`, `dev stop`, `emulator list`): their flags, and the result data each puts in `--json` output | What works on one release works on every later one |
| The environment variables Composer writes for a template Service, such as `API_URL` and `DATABASE_URL` ([ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md)) | Their names and the meaning of their values do not change |
| The deploy state an earlier release wrote | Every later release reads it and deploys over it |
| Each node's address and the Alchemy resource IDs of the resources it becomes (the [glossary](../03-domain-model/glossary.md#address-and-logical-id) defines both) | A later release computes them the same way, and its Prisma Cloud resources ([ADR-0071](ADR-0071-composer-owns-its-prisma-cloud-resources.md)) change no property in a way that replaces a resource. So a redeploy after an upgrade, with the app's code unchanged, updates every resource in place and never replaces or deletes one |
| The tables Composer's own modules, such as the auth module, keep in the app's database | Every later release works with the tables an earlier one created, and changes them only by migrating them forward |

The last three rows are Composer's equivalent of the ORM's promise about the tables it keeps in your database. They matter most, because breaking them loses a user's deployed data, not just their build.

Not covered:

- The subpaths Composer's deploy and `prisma dev` run rather than an application imports: those named `internal`, such as `@prisma/composer/internal/converge`, and the `*-entrypoint` and `local-target/*-main` subpaths of `@prisma/composer-prisma-cloud`. The `prisma` CLI loads the converge entry from the app's own install. Since the `prisma` CLI refuses a second copy of `@prisma/composer`, the two are one install; the converge contract number of [ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md) still guards a host that drives Composer some other way.
- `@prisma/composer-cli`, whose interface is for the `prisma` CLI. `prisma` depends on one exact Composer version and moves with it.
- The `--json` envelope, exit codes and help text of the commands. The `prisma` CLI produces those, and its own policy covers them.
- The data `prisma dev` keeps for local emulators. A release may ask you to start again with `prisma dev --fresh`.

The rest of the shared policy applies as written: what a release may still change (bugs, security fixes, undocumented detail, and runtime versions whose maker no longer supports them), maturity levels for packages and prefixed names for unfinished functions, fixes in the newest release only, and 12 months of critical and security fixes for the previous major after a new one ships. For runtimes, Composer takes the rule from Prisma ORM's decision record 222: a floor is a version the tests run, and within a major it rises only once its maker stops supporting it.

### What must be true before the first GA release

- Every Prisma Cloud endpoint Composer calls is stable on the platform.
- The Prisma ORM version Composer names is a GA release.
- Tests fail when a release stops reading deploy state an earlier release wrote, or changes how an address or an Alchemy resource ID is computed.
- CI runs every Node.js floor Composer declares. Today it does not run the lowest version of each line, such as 24.11.
- The reference documentation describes every part of the surface above, because the policy covers only what it describes.
- Composer's commands stop declaring the `preview` maturity, since [What GA will cover](#what-ga-will-cover) promises them.
- The first GA release's version is chosen. Its major and minor are those of the ORM release it names, as [Why it stays `0.x` until GA](#why-it-stays-0x-until-ga-and-then-takes-the-orms-version) says.

### Until Composer is GA

- **Any minor may break.** A new release raises the minor, and any minor may contain breaking changes, including changes to deploy state or to resources that need a destroy and redeploy of an environment.
- **Fixes go into the newest release only.** No fix is published for an older minor.
- **Every release's notes list each breaking change and what to do.** The release pull request adds the notes as `docs/releases/v<version>.md` ([format](../../releases/README.md)). CI refuses a release pull request while the file is missing, empty or still holds the template's placeholder, and the publish workflow puts the file at the top of the GitHub Release, above GitHub's list of merged pull requests. Without this, a user upgrading across minors that may each break has nothing to go on but pull request titles.
- **What to install together.** Each Composer release names one exact Prisma ORM version, and each `prisma` release depends on one exact Composer version. An application lists its Composer packages at the version its `prisma` includes, its Prisma ORM packages at the version that Composer release names, and `prisma` itself at an exact version, not a range. A range on `prisma` would let an update move it to a release that carries a newer Composer than the application lists, and the `prisma` CLI refuses that, as the next sentence says. So the application moves Composer, `prisma` and its ORM packages together, by hand. The `prisma` CLI refuses a Composer command when the project has a second copy of `@prisma/composer`, even at the same version (prisma-cli's decision record 0007), so an application that runs its own `prisma` gets one copy.
- **Composer's commands are labelled preview.** Each command Composer defines (`deploy`, `deploy list`, `dev`, `dev url`, `dev stop`, `emulator list`) declares the `preview` maturity, so help warns that it may change or be removed in any release, and the JSON command list gives it as `preview`. A command can promise no more than the package that defines it, and Composer is not GA. `prisma`'s own `deploy`, which runs Composer's, sets its level in prisma-cli (prisma/prisma-cli#472).
- **Runtimes.** The commands run on the Node.js versions every package declares in `engines`. An application that uses Prisma ORM also needs the ORM's minimum Node.js version. Any minor may raise a floor.
- **Tags.** `latest` is the release a maintainer promoted, `next` the newest published release, and `dev` a build of every push to `main` ([versioning](../../oss/versioning.md)).

## Consequences

- The versioning and support page on prisma.io describes Composer as `0.x` and not GA, lists the promises above, and says what GA will cover.
- A release needs its notes before it merges. `pnpm bump-minor` writes the file with a placeholder, and CI fails until the maintainer replaces it.
- A change that alters deploy state, an address, an Alchemy resource ID, a template Service's variables or a module's tables is a breaking change, and its release notes say whether environments must be destroyed and deployed again. Composer has no destroy command, so such a note links the [`destroy` operation](../../guides/deploying.md).
- Reaching GA is a separate decision, taken when the conditions above hold. It amends this record.
- Taking the ORM's major and minor after GA has costs. A Composer-only feature release is a patch number, and a breaking change to Composer's GA surface waits for the ORM's next major. And because `@prisma/composer-prisma-cloud` names the ORM as an exact peer dependency ([ADR-0046](ADR-0046-the-orm-facade-is-a-peer-dependency.md)), each ORM minor needs a Composer release that names it, published with it: otherwise an application's update that moves the ORM to the new minor stops on Composer's peer dependency.

## Alternatives considered

- **GA together with Prisma ORM 8.0.** Rejected for the reasons in [Why Composer is not GA yet](#why-composer-is-not-ga-yet): the experimental platform endpoints alone could break installed versions.
- **Number Composer `8.x.y-ea.N` before GA, like an unfinished ORM package.** Rejected: `0.x` already says any release may break, and an application lists a pre-GA Composer exactly, so sharing the ORM's numbers before GA would gain it nothing.
- **Keep Composer's own version numbers after GA.** Rejected when `prisma` moved to the ORM's major and minor: an application could then not give Composer the same range as its ORM and `prisma` lines, and an update could move one without the others.
- **Say nothing about GA until it comes.** Rejected: users deciding whether to build on Composer need to know what it will promise, and naming the surface now tells contributors what they must not break once it is GA.
- **Keep GitHub's generated notes only.** Rejected: pull request titles do not say what a user must do, and on `0.x` every minor may need them to do something.
- **Notes as the ORM writes them.** Prisma ORM's notes file is the whole GitHub Release body, with a fixed section order, and its publish workflow fails without it. We keep GitHub's list of merged pull requests below our notes, because a `0.x` release's notes cover only breaking changes and the list shows everything else. We check in CI, on the release pull request, because every normal release goes through one, and a mistake found there costs an edit rather than a failed publish. The publish workflow does not check, because a manual re-publish of an old release, which has no notes file, must still work. Such a re-publish creates its GitHub Release with generated notes only.

## Related

- The [Prisma versioning and support policy](https://www.prisma.io/docs/versioning-and-support), whose structure this record follows, and Prisma ORM's decision record 222, version support policy, for runtime floors.
- [ADR-0027](ADR-0027-two-packages-compose-and-compose-prisma-cloud.md), [ADR-0035](ADR-0035-public-entrypoints-live-in-src-exports.md): the published packages and their subpaths.
- [ADR-0044](ADR-0044-errors-are-structural-envelopes-with-dotted-namespace-codes.md): error codes.
- [ADR-0045](ADR-0045-deploy-state-lives-behind-the-platform-state-api.md), [ADR-0046](ADR-0046-the-orm-facade-is-a-peer-dependency.md), [ADR-0049](ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md), [ADR-0050](ADR-0050-composer-runs-as-prisma-deploy-and-prisma-dev.md), [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md), [ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md), [ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md).
- [Versioning](../../oss/versioning.md): the release procedure.
