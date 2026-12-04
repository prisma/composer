# ADR-0049: Composer's configuration is the `composer` section of `prisma.config.ts`

Amended 2026-12-05: the section takes an optional `app`, the app root itself, in place of `entry` ([ADR-0003](ADR-0003-deploy-derives-everything-from-the-root-node.md)).

- **What `app` holds.** The validator accepts only a root built with `appRoot()` and refuses `app` with `entry` (`CONFIG.APP_AND_ENTRY`). `entry` already takes any module, because a file's default export is the only way to name a module there; `app` names the root directly, and a sub-module in the config has nothing to be the root of. `ENTRY_MISSING` now means none of `app`, `entry` and an override is set.
- **Where commands read it.** `deploy`, `destroy`, `log`, `devUrl` and `prisma dev` never build the graph from the `app` in `value`. The CLI engine loads the file with jiti, and an app evaluated by jiti runs on a second copy of Composer and of the extensions the app imports. So the commands import `file` natively, as they import an entry, and take the root from that import's `composer.app`; one loader reads the app in every command. The file is therefore evaluated twice per command: once by the engine, once natively. A file that only the engine's loader understands fails the native import with `COMPOSE.CONFIG_UNLOADABLE`, and a native import with no `composer` export fails with `COMPOSE.CONFIG_EXPORT_INVALID`.
- **When `value` and `file` disagree.** A programmatic caller can hand a `value` that is not the section of `file`. The command compares the names of the two roots and refuses a mismatch with `CONFIG.APP_MISMATCH`; deploying the root in `file` while the caller's `value` names another app would deploy something the caller did not ask for. Only the name is compared, because a root's body is a function.
- **How `prisma dev` handles edits.** Before this amendment, any edit to the file paused rebuilds until a restart, so both threads of dev always read the same section. With the root in the file, an app edit is an edit to the file or to a file it imports, and the requirement is that dev either rebuilds with both threads using the same config, root and build declarations, or pauses. It never runs half-applied. The main thread cannot read the file again: it holds the section and the graph from the start, and Bun does not evaluate a module again when it is imported with a new query string, so the main thread would keep the old objects. So:
  - An edit to `prisma.config.ts` itself still pauses, whichever field changed. This includes a root written inline in the file. Comparing the old and new section is not enough there: an option captured inside an extension or adapter factory call, such as a region, lives in a closure and cannot be compared, and the main thread would keep the old one.
  - An edit to a file the config imports rebuilds. The worker imports the config fresh, and before converging compares the section's extension ids, state extension, `entry` and each adapter's source with those of the first converge. When they differ it returns `config-changed` without converging, and dev pauses as for an edit to the file.
  - The worker also compares each service's build declaration with the one the main thread took at start, because the main thread assembles each service and starts its dev server from that declaration. A change fails the rebuild with `DEV.BUILD_CHANGED`, which asks for a restart.
  - What is not caught: an option captured inside a factory call in a file the config imports. Changing one needs a restart that dev does not ask for. Catching it needs descriptors and adapters to carry their options as data, which is a contract change this amendment does not make.
  - These rules apply to an `entry` config too. App edits outside `prisma.config.ts` rebuild live in both forms; an app written in the file itself needs a restart after each edit, so the docs recommend keeping the root in its own module and importing it.

Amended by [ADR-0068](ADR-0068-destroy-runs-alchemy-in-process.md): `destroy` has no second process and generates no stack file. It loads `prisma.config.ts` once, in the calling process.

Amended by [ADR-0067](ADR-0067-prisma-dev-converges-in-a-worker-thread.md): `prisma dev` generates no dev stack file. The worker thread that runs each dev converge imports `prisma.config.ts` itself and takes its `composer` section; where this record says the dev stack file or the second process of `prisma dev` does that, read the worker thread.

```ts
// prisma.config.ts
import { defineConfig as composer, dotenv, environmentVariables } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  composer: composer({
    entry: './module.ts',
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
    config: [dotenv(), environmentVariables()],
    secrets: [dotenv(), environmentVariables()],
  }),
  orm: /* the ORM's own section, unchanged */,
});
```

## Decision

Composer reads its configuration from one place: the `composer` section of the app's `prisma.config.ts`, the file every Prisma CLI command family already shares. There is no separate Composer config file.

The section holds the `PrismaAppConfig` that [ADR-0017](ADR-0017-control-plane-loads-through-the-app-config.md) describes: the extension descriptors the deploy looks nodes up in, and the one state store. It also takes three optional fields: `entry`, the module whose default export is the application root; `config`, the config adapters; and `secrets`, the secrets adapters ([ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)). The CLI engine (the command-line runtime every Prisma command family mounts into) loads the file, and Composer's section validator hands the command a `ComposerConfigSource`: `{ value, file }`, the validated section and the file that declared it. The programmatic operations on `@prisma/composer/control` take the same `ComposerConfigSource` as a required `config` input, and run the same checks on it.

- `entry` is an input to the tool, like the ORM section's schema path, not an application fact. It resolves against the directory of the declaring file. `--entry <path>` on `prisma deploy` and `prisma dev`, or an operation's `entry` input, overrides it and resolves against the working directory. With neither, the command fails with `CONFIG.ENTRY_MISSING`.
- `config` and `secrets` are arrays of adapters. Both default to `[environmentVariables()]`, applied by the command when it reads them, not by the validator. Only the command's first process calls an adapter. `deploy` runs Alchemy in that process and hands `lower()` what Load read as a value ([ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md)). A `destroy`'s and `prisma dev`'s second process, which runs Alchemy, reads what the first process's Load read from the app configuration file instead (ADR-0062).

## Reasoning

The Prisma CLI engine already discovers, evaluates and merges `prisma.config.ts`, and it gives each command family a named section with a validator of its own. A second Composer-only file meant a second loader, a second discovery rule (walking up from the deploy entry rather than from where the command runs), and a second file for users to learn. With the configuration in the shared file, Composer has one loader, the engine's, and one discovery rule, the engine's: from the command's working directory up to the repository root.

The section holds executable values. Extension descriptors carry provider layers, container lifecycles and preflight hooks, and adapters are functions; none of these can be described by a schema. So the validator checks only what identifies each value: `extensions` is an array of objects, each with a non-empty string `id` and an object `nodes`, and the ids are distinct; `state` is an object with a string `extension` and a `create` function; `entry`, when present, is a non-empty string; `config` and `secrets`, when present, are arrays of functions. The validator never calls an adapter. Everything else passes through untouched: the command receives the descriptors and adapters as the very objects the config file built, never copies. Any other top-level key of the section is an error, because a key the validator does not know is a key the deploy would silently ignore.

The engine resolves a section over the chain of config files it loaded, nearest first, and by default merges a section key by key. Composer's section declares its own merge, which takes the nearest declaring file's section whole. A section therefore always comes from exactly one file, and that matters beyond tidiness: `destroy` and `prisma dev` run the infrastructure engine (Alchemy) in a second process, and the stack file generated for that process imports the declaring `prisma.config.ts` and reads its `composer` export. A section assembled from two files would have no single file to import.

That import is also why the command needs the declaring file, not only the section. The engine gives the validator the section's provenance, the files that declared it, nearest first, and the engine's own guidance is that a validator resolves what it needs from provenance and returns it in its value. So the validator returns `{ value, file: provenance.files[0] }`, and every command that declares the section receives the file without doing anything itself.

The second process imports the file for its descriptors, not for its values. It runs no adapter: the first process writes what its Load read from the app configuration, and its node addresses, to the app configuration file, readable only by its owner and deleted when the converge ends, and the stack file reads it from `@prisma/composer/internal/app-configuration-file`, an entry that is not public API. The app configuration file is not `prisma.config.ts`. So a deploy calls each adapter once, in its first process, a `.env` file edited during a deploy cannot change what is deployed, and a secrets manager is asked once per deploy. `prisma dev` calls the adapters in its first process at start and again at each rebuild.

What makes a section valid lives in one module that does not import the engine, because `@prisma/composer` must not depend on it. The validator calls that module and turns its findings into engine diagnostics. The programmatic operations call the same module at the start of the pipeline, before the entry is loaded and before any container, preflight or deploy engine runs: a host that drives a deploy from code evaluates `prisma.config.ts` itself and passes `config: { value, file }`, and gets the same refusals a CLI user would. Passing the whole export instead of its `composer` property is caught this way, with a fix that says so. One invariant cannot be checked in-process: under `destroy` and `prisma dev`, the second process imports `file` and uses its `composer` export, while the first process uses `value`, so the two must be the same section. Checking it would mean evaluating the user's config file inside `@prisma/composer`, which is the private loader this decision removes.

The old setup is refused, not migrated. A project that still has only `prisma-composer.config.ts` gets `CONFIG.SECTION_MISSING` from the validator, which names the old file because the engine gives the validator no directory to look in when no file declares the section. A section that still carries the old `configPath` pointer gets `CONFIG.FIELD_RETIRED`. A declaring file with `prisma-composer.config.{ts,mts,mjs,js}` beside it gets `CONFIG.FILE_RETIRED`, from the validator on the CLI and from the pipeline's check in code, so an old file is never silently ignored. All three name the fix: move `extensions` and `state` into the section and delete the old file. Only that directory is checked; searching further would be guessing.

Moving evaluation into the engine also retired Composer's effect pre-flight. The pre-flight inspected the installed tree to explain a failed import of Alchemy as `DEPS.EFFECT_VERSION_CONFLICT`. Alchemy declares a loose peer range on `effect` (`>=4.0.0-rc.115 || >=4.0.0`), and a different `effect` hoisted into the app does break it at import time: `alchemy@2.0.0-beta.78` and `beta.79` fail to import with `effect@4.0.0-rc.118` and import cleanly with `rc.115` (checked 2026-09-30). But the `composer` section imports Alchemy through the extensions' `/control` entries, so a broken tree fails the moment the engine evaluates `prisma.config.ts`, with `CLI.CONFIG_UNREADABLE` naming the file and carrying the module error, before any Composer code runs. The case is rare, because the public packages pin every `effect`-family package Alchemy would otherwise float, and only the user's package manager can fix it. A failed import of an operation's executor is reported as `DEPS.EXECUTOR_UNLOADABLE` with the import error.

## Consequences

- `prisma.config.ts` is the only config file Composer reads. Examples and fixtures declare the section there, next to any `orm` section.
- `deploy` loads no stack file and starts no second process: it passes the section `value` to the `lower()` of the app's own install ([ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md)).
- The generated destroy and dev stack files import the declaring `prisma.config.ts` and pass its `composer` export to `lower()`. The second process evaluates the whole file, not only Composer's section: the imports of every section in it, such as the ORM's config module and `definePrismaConfig`'s package, run there with the second process's environment, and a failure in any of them fails the command. This is accepted because the section's descriptors are functions that cannot cross a process boundary, so the second process must import the file that built them.
- The second process reads what the first process's Load read, and the first process's node addresses, from the app configuration file the first process names in `PRISMA_COMPOSER_APP_CONFIGURATION_FILE`. A stack file run by hand after the run ended cannot read the app configuration file, because it is gone.
- `dev` reads the section once, at start, and watches the declaring file. After an edit it reports that the file changed and pauses rebuilds until it is restarted, so the two processes never run against different versions of the file. When what an adapter returns changes, it pauses the same way. *(Amended 2026-12-05: it also pauses when a file the config imports changes the section's extensions, state store, `entry` or adapters, and fails a rebuild whose build declarations changed, as the amendment at the top says.)*
- `deploy`, `destroy`, `dev` and `log` on `@prisma/composer/control` take a required `config: ComposerConfigSource` and never look for a config file. Their `entry` input is optional and overrides `config.value.entry`. `log` reads only `value`, and `file` when the section holds `app`; it takes the same input so a host builds it once. *(Amended 2026-12-05: their `entry` input overrides `app` too.)*
- `@prisma/composer-cli/family` exports no `ComposerSection`; the section's value type is `ComposerConfigSource`, exported from `@prisma/composer/control`.
- A broken `effect` tree fails fast: it surfaces as the engine's `CLI.CONFIG_UNREADABLE` with exit code 2, not as a Composer code. `DEPS.EFFECT_VERSION_CONFLICT` does not exist.
- On the CLI, every section-level failure (`CONFIG.SECTION_MISSING`, `CONFIG.FIELD_RETIRED`, `CONFIG.FILE_RETIRED` and field errors) appears as a diagnostic under the engine's `CLI.CONFIG_SECTION_INVALID` headline. In code, the same `CONFIG.` code is the failure itself. An adapter that throws or returns something other than an object fails the command with `CONFIG.ADAPTER_FAILED` or `CONFIG.ADAPTER_INVALID`.
- `c12` is not a Composer dependency.
- The dependency-cruiser configuration excludes `prisma.config.ts` by name, so the `/control` imports in the section are not cruised, and [ADR-0028](ADR-0028-numbered-domains-and-layers-enforced-by-dependency-cruiser.md)'s constraint that examples, the website and tests import only the published packages does not cover the file that imports `/control` entries.

## Alternatives considered

- **Keep `prisma-composer.config.ts` and point to it from the section** (a `configPath` field): rejected. It keeps two files, two loaders and two discovery rules, which is the confusion this decision removes.
- **A schema-declared section** (`defineConfigSection({ schema })` with the engine's `reference()` helper): rejected. The engine's schema path does not reject unknown keys, emits `CLI.` codes rather than Composer's `CONFIG.` codes, and cannot give `configPath` its own migration message.
- **The engine's default per-key merge**: rejected. A section merged from several files has no single file for the generated stack to import.
- **Migrate the old file automatically**: rejected. Rewriting a user's `prisma.config.ts` is out of place for a deploy command; a refusal naming the exact change is deterministic and short.
- **The second process runs the adapters again**, which an earlier version of this decision did, with the requirement that an adapter return the same values for the same environment in both processes. Rejected: a `.env` file edited during the deploy, or an adapter whose answer changed, could deploy values the first process never checked, and a secrets manager was asked twice. The app configuration file holds exactly what the first process's Load read.
- **Keep the effect pre-flight**: rejected for the reasons above. It would be a second, Composer-owned check for a failure the engine already reports, fixable only in the user's package manager.
- **An engine hook that lets a command family veto config evaluation with its own diagnostic**, so the effect check could run before the engine evaluates `prisma.config.ts`: rejected. It would be an engine extension point with one consumer.
- **Composer's commands load the config themselves, after running the effect check**: rejected. It has the same cost in practice, and only Composer's commands would benefit.
- **Run the effect check at import time inside `@prisma/composer/config`**: rejected. It depends on the import order in the user's file, and import sorters such as Biome's organize-imports put `@prisma/composer-prisma-cloud/control`, which loads Alchemy, before `@prisma/composer/config`.
- **Make the extensions' `/control` entries import Alchemy lazily**, so evaluating the config never loads it: rejected for now. Those entries import Alchemy and `effect` at module load in many files, so this is a refactor of the lowering layer.
- **Programmatic operations that find the config themselves**: rejected. It would need a private loader in `@prisma/composer`, which must stay free of the engine.
- **The handler recovers the declaring file by resolving the config chain again**: rejected. It repeats work the engine already did for the validator, and a command that forgot the call would silently skip the old-file check. The validator returns the file instead.

## Related

- [ADR-0017](ADR-0017-control-plane-loads-through-the-app-config.md) — the control-plane firewall this section carries.
- [ADR-0043](ADR-0043-the-control-subpath-is-the-programmatic-deploy-surface.md) — the programmatic surface that takes the `config` input.
- [ADR-0044](ADR-0044-errors-are-structural-envelopes-with-dotted-namespace-codes.md) — the `CONFIG` and `DEPS` namespaces.
- [ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md) — the config and secrets adapters, the app configuration and the app configuration file.
- [ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md) — `deploy` runs Alchemy in its own process, so only `destroy` and `prisma dev` import the declaring file in a second process.
