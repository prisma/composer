# ADR-0072: Composer follows Prisma's versioning policy from its first GA release, and stays `0.x` until then

## Decision

Prisma Composer is not Generally Available (GA). Its packages stay at `0.x` versions, and any release may break them. From its first GA release, Composer follows the [Prisma versioning and support policy](https://www.prisma.io/docs/versioning-and-support) that Prisma ORM follows, with the public surface this record defines. Until then, the promises under [Until Composer is GA](#until-composer-is-ga) hold.

```jsonc
// an application's package.json while Composer is 0.x
"@prisma/composer":              "0.43.0",
"@prisma/composer-prisma-cloud": "0.43.0",
"@prisma/orm-postgres":          "8.0.0-rc.28", // the ORM version Composer 0.43.0 names
"prisma":                        "8.0.0-rc.43"  // a prisma release that carries Composer 0.43.0
```

Three packages make up Composer: `@prisma/composer` (the framework), `@prisma/composer-prisma-cloud` (the Prisma Cloud target) and `@prisma/composer-cli` (the commands the `prisma` CLI mounts). They always share one version.

## Reasoning

### Why Composer is not GA yet

A GA promise says an upgrade within a major needs no change to your code, your files or what the product stored for you. Composer cannot keep that promise today, for reasons outside its own code as well as inside it:

- **It calls platform endpoints that are still experimental.** Deploy state lives behind Prisma Cloud's state API ([ADR-0045](ADR-0045-deploy-state-lives-behind-the-platform-state-api.md)), and platform variables are written through the environment-variable endpoints ([ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)). The platform marks both experimental. The platform serves one live API to every installed Composer version, so a change there breaks versions that users already have, whatever Composer promised.
- **It depends on Prisma ORM release candidates.** `@prisma/composer-prisma-cloud` takes the ORM's database package as a peer dependency at one exact version ([ADR-0046](ADR-0046-the-orm-facade-is-a-peer-dependency.md)). While that version is a release candidate, an ORM upgrade may break Composer's users too.
- **Its surface still changes.** The configuration section, the commands and the stored deploy state have all changed shape across recent releases, and the move of deploy state to the platform state API needed a destroy and redeploy of every environment.

### Why it stays `0.x` and is not renumbered to match the ORM

Prisma ORM numbers its unfinished packages `8.3.0-ea.0` under its own major. Composer could take the same form, as `8.x.y-ea.N`. We keep `0.x` because Composer's major has no tie to the ORM's: Composer pins an exact ORM version and moves to a new one in an ordinary release, and the `prisma` CLI has version numbers of its own for the same reason. Sharing the ORM's major would suggest a link that is not there. Under [SemVer](https://semver.org/#spec-item-4), `0.x` already tells a user that any release may break, which is the truth.

### What GA will cover

The shared policy covers everything a product's reference documentation describes. For Composer, that is:

| What | The promise within a major |
| --- | --- |
| The TypeScript API of the published subpaths of `@prisma/composer` and `@prisma/composer-prisma-cloud`, including the operations on `@prisma/composer/control` and the `/testing` subpaths | Code that compiles against one release compiles against every later one, and behaves as the reference documentation says |
| The `deploy` section of `prisma.config.ts` | A section one release accepts, every later release accepts |
| The commands Composer adds to `prisma` (`deploy`, `deploy list`, `dev`, `dev url`, `dev stop`, `emulator list`): their flags, exit codes, error codes and `--json` output | What works on one release works on every later one |
| The deploy state an earlier release wrote | Every later release reads it and deploys over it |
| The identity of each deployed resource | A later release computes every node's address ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)) and the identity it gives each Prisma Cloud resource the same way, so a redeploy after an upgrade updates resources in place and never replaces or deletes them |

The last two rows are Composer's equivalent of the ORM's promise about the tables it keeps in your database. They matter most, because breaking them loses a user's deployed data, not just their build.

Not covered:

- `@prisma/composer/internal/*`, whose name says it is not for applications.
- `@prisma/composer-cli`. Its interface is for the `prisma` CLI, which depends on one exact Composer version and moves with it. Applications use Composer's commands through `prisma`.
- The data `prisma dev` keeps for local emulators. A release may ask you to start again with `prisma dev --fresh`.

The rest of the shared policy applies as written: what a release may still change (bugs, security fixes, undocumented detail, and runtime versions whose maker no longer supports them), maturity levels for packages and prefixed names for unfinished functions, fixes in the newest release only, and 12 months of critical and security fixes for the previous major after a new one ships. Composer's runtime floors follow the rule Prisma ORM's records in its decision record 222: a floor is a version the tests run, and within a major it rises only once its maker stops supporting it.

### What must be true before the first GA release

- Every Prisma Cloud endpoint Composer calls is stable on the platform.
- The Prisma ORM version Composer names is a GA release.
- Tests fail when a release stops reading deploy state an earlier release wrote, or changes how an address or a resource's identity is computed.
- The reference documentation describes every part of the surface above, because the policy covers only what it describes.
- The major version of the first GA release is chosen.

### Until Composer is GA

- **One version, any minor may break.** All three packages are released together at one version. A new release raises the minor, and any minor may contain breaking changes, including changes to deploy state or resource identity that need a destroy and redeploy.
- **Fixes go into the newest release only.** No fix is published for an older minor.
- **Every release's notes list each breaking change and what to do.** The release pull request adds the notes as `docs/releases/v<version>.md`, CI refuses a release pull request without them, and the publish workflow puts them at the top of the GitHub Release, above the list of merged pull requests. Without this, a user upgrading across minors that may each break has nothing to go on but pull request titles.
- **What to install together.** Each Composer release names one exact Prisma ORM version, and each `prisma` release depends on one exact Composer version. An application lists its Composer packages at one exact version, the one its `prisma` carries, and its ORM packages at the version that Composer release names. The `prisma` CLI stops a Composer command when the project has a second copy of `@prisma/composer`.
- **Runtimes.** The commands run on the Node.js versions every package declares in `engines`. An application that uses Prisma ORM also needs the ORM's minimum Node.js version. Any minor may raise a floor.
- **Tags.** `latest` is the release a maintainer promoted, `next` the newest published release, and `dev` a build of every push to `main` ([versioning](../../oss/versioning.md)).

## Consequences

- The versioning and support page on prisma.io describes Composer as `0.x` and not GA, lists the promises above, and says what GA will cover.
- A release needs its notes before it merges. `pnpm bump-minor` writes the file with a placeholder, and CI fails until the placeholder is replaced.
- A change that alters deploy state, an address or a resource's identity is a breaking change, and its release notes say whether environments must be destroyed and deployed again.
- Reaching GA is a separate decision, taken when the conditions above hold. It amends this record.

## Alternatives considered

- **GA together with Prisma ORM 8.0.** Rejected for the reasons in [Why Composer is not GA yet](#why-composer-is-not-ga-yet): the experimental platform endpoints alone could break installed versions.
- **Number Composer `8.x.y-ea.N`, like an unfinished ORM package.** Rejected: it ties Composer's major to the ORM's.
- **Say nothing about GA until it comes.** Rejected: users deciding whether to build on Composer need to know what it will promise, and naming the surface now tells contributors what they must not break once it is GA.
- **Keep generated release notes only.** Rejected: pull request titles do not say what a user must do, and on `0.x` every minor may need them to do something.

## Related

- The [Prisma versioning and support policy](https://www.prisma.io/docs/versioning-and-support).
- Prisma ORM's decision record 222, version support policy, and its `docs/oss/versioning.md`, which this record mirrors.
- [ADR-0027](ADR-0027-two-packages-compose-and-compose-prisma-cloud.md), [ADR-0035](ADR-0035-public-entrypoints-live-in-src-exports.md): the published packages and their subpaths.
- [ADR-0044](ADR-0044-errors-are-structural-envelopes-with-dotted-namespace-codes.md): error codes.
- [ADR-0045](ADR-0045-deploy-state-lives-behind-the-platform-state-api.md), [ADR-0046](ADR-0046-the-orm-facade-is-a-peer-dependency.md), [ADR-0049](ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md), [ADR-0050](ADR-0050-composer-runs-as-prisma-deploy-and-prisma-dev.md), [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md).
- [Versioning](../../oss/versioning.md): the release procedure.
