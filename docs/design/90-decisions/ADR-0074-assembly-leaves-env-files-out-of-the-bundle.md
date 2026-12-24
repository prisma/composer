# ADR-0074: Assembly leaves `.env` files out of the bundle

Amended 2026-12-24: this record first also had the deploy list the variables that the left-out files set. That was wrong, and it was removed before any release contained it. The reason is under Alternatives considered.

## Decision

`next build` with `output: 'standalone'` copies the app's `.env` and `.env.production` into `.next/standalone`. The deploy does not upload them:

```text
.next/standalone/apps/web/        the bundle
  server.js                 →       server.js
  .env                              (left out)
  .env.production                   (left out)
```

Assembly removes every entry named `.env`, or whose name starts with `.env.`, from the bundle it has staged. That holds at any depth, inside `node_modules` too, for a file, a folder or a symlink, and for every build adapter Composer ships. A symlink is removed as a link, and its target is not touched. The user's build output is not changed. Values the build wrote into its own output, such as `NEXT_PUBLIC_*` and prerendered pages, stay as they are.

The deploy does not report the files or the variables they set. A value the live app needs reaches it through the root's input or through a platform variable that the app declares ([ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).

## Reasoning

**An uploaded `.env` moves local values to a remote environment.** A `.env` file holds the values for the developer's own computer. ADR-0064 decides that the deploy copies none of them to a platform variable, because `.env` is read for every environment and can carry a developer's key to production. The build output was a second way for the same values to get there: Next.js reads the file when the server starts and fills in any variable the environment lacks. A live service could write to a development database, and nobody would be told.

**The name decides, because a name is a fixed rule.** The same build always gives the same artifact, on every machine, and the rule fits in one sentence. Assembly does only documented, deterministic steps ([ADR-0005](ADR-0005-users-build-the-framework-assembles.md)). The Compute SDK, which builds template Services, leaves out the same files.

**`node_modules` is included** because a workspace package staged there, such as `packages/db`, can hold its own `.env`.

## Consequences

- An app that reads a variable it does not declare, and that only a `.env` file sets, gets no hint from the deploy that the live app lacks it. The deploy succeeds, and the app finds the variable missing when it runs. In an app in Composer code, setting the variable for the environment afterwards does not replace the service's deployment while the build output is the same, so the app still lacks the value. Declaring the variable and passing it to the service solves both: the deploy checks it, and gives the service a new deployment when it is set. For a database URL, the app declares the database instead, because `DATABASE_URL` is a reserved name.
- An app that relied on a committed `.env.production` loses those values. It must declare the variables and set them in the variable group its environment receives, or, for a value that is not secret, in `env` in `next.config`.
- The rule is in the build adapters Composer ships. A build adapter from another package ships its `.env` files unless it leaves them out itself. The Compute SDK leaves out a template Service's files, before Composer's assembler runs.
- A file whose own name does not match, such as `prod.env`, ships. The same holds for the target of a `.env` symlink, when the target is in the build output under another name. A symlink with another name that points at a left-out file would dangle, and assembly refuses it with an error that says why.
- Under `prisma dev`, a service that runs its built artifact gets the same bundle, so it has no env files either. A dev server such as `next dev` runs in the app's folder and still loads its own.

## Alternatives considered

- **List the variables the left-out files set, when the environment does not receive them.** This was first part of the decision: the deploy printed each name with the command that sets it, and repeated it in `--json`. Rejected: the values in `.env` were never meant for the live app, so leaving them out is not a loss to report. For an app that relied on a committed `.env.production` the loss is real, and this record accepts it: such an app should declare those variables ([ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)), and the upgrade steps say so. For a name that is local on purpose, the line comes back on every deploy, and the only way to remove it is to put a value on the platform that does not belong there. People stop reading a warning that is always there. An app already has a way to say which variables it needs, and the deploy checks those.
- **Leave out what Git ignores.** Rejected: the answer depends on the repository and the machine, and needs Git at deploy time. It is also hard to predict: Prisma's Next.js starter ignores `.env*`, while other apps commit `.env.production`.
- **Keep `.env.production`.** Rejected: it is not reliably free of secrets, and a server built with `next build` reads it in every environment, previews included. A template Service already loses it.
- **Refuse to deploy while an env file is in the build output.** Rejected: `next build` puts it there for almost every app, and the author has no setting to stop it.
- **Pass the values on to the platform.** Rejected: this is the implicit copy ADR-0064 rejects.

## Related

- [ADR-0005](ADR-0005-users-build-the-framework-assembles.md): what assembly may do to the build output.
- [ADR-0047](ADR-0047-compute-assembly-preserves-safe-runtime-topology.md): how the bundle keeps symlinks.
- [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md): platform variables and the preflight.
- [deploying.md](../../guides/deploying.md).
