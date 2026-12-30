# ADR-0078: Composer ships esbuild's code and brings no install script

## Decision

No package that Composer publishes brings a package that runs a script when it is installed, directly or through a dependency.

`@prisma/composer` needs esbuild to bundle the boot wrapper ([ADR-0008](ADR-0008-wrapper-inlines-everything-except-runtime-builtins.md)), and the `esbuild` package has such a script. So `@prisma/composer` ships esbuild's JavaScript itself:

```text
@prisma/composer
├── dist/esbuild/lib/main.js     esbuild's own file, unchanged, with its licence
└── optionalDependencies
    ├── @esbuild/linux-x64       esbuild's program for one platform; runs no script
    └── …                        the other platforms, all at the version of main.js
```

The build copies the file from the `esbuild` in our lockfile. CI packs `@prisma/composer`, compares the copy and the list of platform packages with that `esbuild`, installs the package with a pnpm that refuses install scripts, and assembles services with it on Linux, macOS and Windows.

## Reasoning

**An install script stops a newcomer.** pnpm 11 and later fail an install at a script that the project has neither allowed nor refused, and `pnpm dlx prisma …` stops at a question about `esbuild`, a package the user never chose. A setting in the project can answer it, but somebody who runs `pnpm dlx` has no project yet.

**esbuild stays because it stops at an import it cannot find.** ADR-0008 relies on that. An earlier bundler only warned, and a deploy that reported success shipped a service that died when it started.

**The script is not needed.** esbuild is one JavaScript file and one program. The program comes in a package per platform, which package managers choose by themselves. The script replaces a small launcher with that program, and downloads the program when the package manager left it out. Composer does not use the launcher.

**The file is copied, not bundled.** esbuild refuses to run from inside another file, because it finds its program from its own place.

## Consequences

- **A fix in esbuild reaches users only with a Composer release.** A range such as `^0.28.1` let their next install pick it up. Composer has no patch releases while it is `0.x` ([ADR-0072](ADR-0072-composer-stays-0x-until-ga-then-follows-prismas-versioning-policy.md)), so a security fix ships in the next minor, together with whatever else is on `main`.
- **Users are not told about an advisory.** Advisories name the package `esbuild`, which their lockfile no longer lists, so `npm audit`, `pnpm audit` and Dependabot stay silent. Only a scanner that reads installed files finds the copy, by the `package.json` beside it. We see an advisory through our own lockfile, where Dependabot updates `esbuild` and `@esbuild/*` as one group. The risk is small: esbuild runs over the developer's own code, on their machine or in CI, and never serves a request.
- **Users cannot repair it by themselves.** An override of `esbuild` has no effect. One of `@esbuild/*` alone gives a program of another version than the JavaScript, and that program stops. The assembly then says which version it must have.
- **An install without esbuild's program cannot deploy.** The script used to download it where scripts may run. The assembly now stops and says what to install. That concerns installs without optional dependencies, a `node_modules` copied from another platform, and an npm lockfile that lists only the platform it was written on ([npm/cli#4828](https://github.com/npm/cli/issues/4828)). We tried the last one with npm 10: `npm ci` succeeds, and nothing fails before this error.
- **A new dependency of `@prisma/composer` with an install script fails CI.** It goes, or it gets the same treatment, before a release. `@prisma/composer-prisma-cloud` still gets `esbuild` through `@prisma/compute-sdk`, until it takes a version without it. From then on the check covers all three published packages.
- The version of the copy, of the platform packages and of the `esbuild` that our own tests use is one exact version.

This ends when esbuild has no install script: the `esbuild` package then comes back as a normal dependency.

## Alternatives considered

- **Keep the `esbuild` package, and write the setting that refuses its script into each project.** `prisma orm init` did that. It does not reach `pnpm dlx`, or a project that never ran `init`.
- **Another bundler, such as Rolldown.** It has no install script, and Alchemy already brings it. By default it only warns about an import it cannot find, and Composer would be tied to the version that Alchemy uses.
- **Download the program when it is missing,** as esbuild's script does. That is the install script again, run by the deploy, where no package manager can ask about it. Whether code may be fetched and run is the project owner's decision. Composer would also own the download: checking what it got, private registries, proxies, and CI without a network. A lockfile that lacks a platform would stay broken for every other native package. The assembly stops before the deploy changes anything, and its error gives the repair.
- **`esbuild-wasm`.** It has no install script, and was about ten times slower in a small test.
- **A package of our own that holds the copy.** Only `@prisma/composer` needs it, so it would be one more package to release.

## Related

- [ADR-0008](ADR-0008-wrapper-inlines-everything-except-runtime-builtins.md) — what esbuild bundles, and why a missing import must stop the deploy.
- [ADR-0071](ADR-0071-composer-owns-its-prisma-cloud-resources.md) — the other copy of somebody else's code that Composer ships.
