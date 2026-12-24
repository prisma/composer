# ADR-0074: Assembly leaves `.env` files out of the bundle, and the deploy names the variables the service will miss

## Decision

`next build` with `output: 'standalone'` copies the app's `.env` and `.env.production` into `.next/standalone`. The deploy does not upload them:

```text
.next/standalone/apps/web/        the bundle
  server.js                 →       server.js
  .env                              (left out)
  .env.production                   (left out)
```

```text
✔ check environment variables (1.2s)
Platform variables with no value:
  - STRIPE_KEY  (set in ".env" of service "shop.web", which the deploy does not upload)
    prisma project variable add 'STRIPE_KEY=<value>' --project 'proj_…' --group 'production'
```

**What is left out.** Assembly removes every entry named `.env`, or whose name starts with `.env.`, from the bundle it has staged. That holds at any depth, inside `node_modules` too, for a file, a folder or a symlink, and for every build adapter Composer ships. A symlink is removed as a link, and its target is not touched. The user's build output is not changed. Values the build wrote into its own output, such as `NEXT_PUBLIC_*` and prerendered pages, stay as they are.

**What the deploy says.** The bundle an assembler returns lists variables set in the files that were left out: `Bundle.leftOutVariables`, each with its name and the name of the file. For `nextjs()` these are the variables Next.js would have read when the server started. For `node()`, the assembler looks at the same files at the root of the built directory. `node()` does not load these files itself, so the service may never have read them. The CLI hands the lists to every extension's preflight, by service address, as `PreflightInput.leftOutVariables`. The Prisma Cloud preflight adds the ones the environment's branch does not receive to its findings, with a `PlatformVariableReader` of kind `left-out-file`. So they are printed, returned and reported like every other platform variable with no value ([ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).

A variable is on the bundle's list when:

- it is set in `.env.production.local`, `.env.local`, `.env.production` or `.env`, the files Next.js documents for a production server, in the folder of the app's `server.js` for `nextjs()` and at the root of the built directory for `node()`. When several files set it, the first of them in that order counts;
- its name has the usual form of an environment variable name, `^[A-Z_][A-Z0-9_]*$`;
- its value is not empty and does not start with `=`;
- for `nextjs()`, it is not `NEXT_PUBLIC_*`, which the build has already written into its output, and not `NODE_ENV`, which the standalone server sets.

The Prisma Cloud preflight then drops `PORT`, `HOST` and every `COMPOSER_` name, because boot or Composer sets those. `DATABASE_URL` and `DATABASE_URL_POOLED` are listed with no command. `UnsetPlatformVariable.advice`, an optional text that any target can give, says what to do instead.

**It is a warning.** Such a variable does not fail the deploy. It also does not trigger the refusals for a variable Prisma Cloud manages or Composer wrote. When the app also declares it as a platform variable, it is one finding with both readers, and the service's schema decides whether it is required.

**Setting the variable reaches the service.** When the operator sets a left-out variable, or changes it later, the next deploy replaces the deployment of the service whose bundle lost it, also when the build output is the same. Any changed variable that no service declares does this ([ADR-0073](ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md#a-variable-the-user-changes-creates-a-new-deployment-too)). One case needs more: when only other services declare the variable, a service normally leaves it out of its comparison, but a service whose own file had set it probably reads it. So the Prisma Cloud preflight hands the lowering `leftOutVariableNames`, the names of the left-out variables by service address, and the lowering keeps those names in that service's comparison. They travel in the preflight's own payload, so no other layer knows about them.

**Only names leave the assembler.** The assembler never puts a variable's value in the bundle's description, so none reaches an event, an error, a log or the run report. One limit remains. The parser reads a later line of a value that spans lines without quotes as a new variable, so a piece of a private key or a token can look like a name. The rules on the name and on a value that starts with `=` drop nearly all such pieces: base64 text and tokens hold lower-case letters or other characters, and padded base32 ends in `=`. They cannot drop all of them, because an upper-case line such as `ABCD=x` inside a value looks exactly like a variable. `ABCD` is then printed. Quoting a value that spans lines avoids it.

## Reasoning

**An uploaded `.env` moves local values to a remote environment.** ADR-0064 decides that the deploy copies no value from the developer's `.env` to the platform, because `.env` is read for every environment and can carry a developer's key to production. The build output was a second way for the same values to get there: Next.js reads the file when the server starts and fills in any variable the environment lacks. A live service could write to a development database, and nobody would be told.

**The name decides, because a name is a fixed rule.** The same build always gives the same artifact, on every machine, and the rule fits in one sentence. Assembly does only documented, deterministic steps ([ADR-0005](ADR-0005-users-build-the-framework-assembles.md)). The Compute SDK, which builds template Services, leaves out the same files.

**`node_modules` is included** because a workspace package staged there, such as `packages/db`, can hold its own `.env`.

**The deploy says what is missing, because leaving the file out can break an app that worked.** Such an app relied on the file without its author knowing. The platform knows which variables the branch receives, so the list holds only what is really missing, and a line goes away once the operator sets the variable. The same deploy must then give the service the value. Prisma Cloud copies variables into a deployment when it creates it, so a service whose build output did not change would keep running without the value, with the warning gone, if the deploy did not compare the variables too. The deploy cannot tell whether the code reads the variable, and a `.env` also holds values that only the developer's computer needs, so it warns and does not fail.

**A database URL gets no command.** The value at hand is the one in `.env`, which is usually a development database, and a command to paste it into would point production at that database. Composer already refuses an app that declares either name, because an app declares its database and reads the URL from that connection. The names are still listed, because an app that reads `process.env.DATABASE_URL` stops working without it.

**The two fields are general.** A build adapter knows which files it left out and which variables they set. A target knows which variables an environment supplies. Neither `leftOutVariables` field names a framework or a platform.

## Consequences

- An app that relied on a committed `.env.production` must set those values in the variable group its environment receives, or, for a value that is not secret, in `env` in `next.config`.
- An app that declares no platform variable and has a left-out variable now makes the preflight's calls to Prisma Cloud. As for every other app, a read that fails stops the deploy. For an app with neither, the preflight makes no call, as before.
- When only other services declare a left-out variable, whether this service compares it depends on the file being in the build output. When a developer's computer has the file and CI does not, deploying in turn from each replaces the service's deployment every time, although the rest of the build output is the same. A deploy again from the same place replaces nothing.
- A template Service's files are left out, but not listed: the Compute SDK's rule removes them before Composer's assembler runs. Its behaviour does not change with this record.
- The rule is in the build adapters Composer ships, because only the adapter knows the server's folder. A build adapter from another package ships its `.env` files unless it leaves them out itself.
- An app that declares its database and keeps `DATABASE_URL` in `.env` for its own commands sees that line on every deploy, unless its branch receives a variable of that name.
- `prisma` has its own copy of the CLI, and an older one does not pass the list to the preflight. The files are then left out with no warning, so `prisma` is upgraded together with the Composer packages.
- A variable whose name has lower-case letters is not listed, so an app that reads `stripe_key` from such a file gets no warning. The same holds for the form `KEY: value`, which Next.js accepts and Node's parser ignores.
- A file whose own name does not match, such as `prod.env`, ships. The same holds for the target of a `.env` symlink, when the target is in the build output under another name. A symlink with another name that points at a left-out file would dangle, and assembly refuses it with an error that says why.
- Under `prisma dev`, a service that runs its built artifact gets the same bundle, so it has no env files either, and `prisma dev` does not list their variables. A dev server such as `next dev` runs in the app's folder and still loads its own.

## Alternatives considered

- **Leave out what Git ignores.** Rejected: the answer depends on the repository and the machine, and needs Git at deploy time. It is also hard to predict: Prisma's Next.js starter ignores `.env*`, while other apps commit `.env.production`.
- **Keep `.env.production`.** Rejected: it is not reliably free of secrets, and a server built with `next build` reads it in every environment, previews included. A template Service already loses it.
- **Refuse to deploy while an env file is in the build output.** Rejected: `next build` puts it there for almost every app, and the author has no setting to stop it.
- **Warn about every variable in the files, without asking the platform.** Rejected: the warning would stay after the operator set the variables, and people stop reading a warning that is always there.
- **List every name, whatever its form.** Rejected: that prints pieces of a value that spans lines without quotes. Prisma Cloud stores no name with a lower-case letter, so the operator could not set one anyway.
- **Print the command for `DATABASE_URL` too.** Rejected: it invites the operator to paste the development database's URL into production.
- **Do not compare left-out variables, and tell the operator to rebuild.** Rejected: a build that is the same byte for byte would still keep the old deployment, and the deploy would say nothing.
- **Pass the values on to the platform.** Rejected: this is the implicit copy ADR-0064 rejects.

## Related

- [ADR-0005](ADR-0005-users-build-the-framework-assembles.md): what assembly may do to the build output.
- [ADR-0047](ADR-0047-compute-assembly-preserves-safe-runtime-topology.md): how the bundle keeps symlinks.
- [ADR-0064](ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md): platform variables and the preflight.
- [deploying.md](../../guides/deploying.md) and [deploy-cli.md](../10-domains/deploy-cli.md).
