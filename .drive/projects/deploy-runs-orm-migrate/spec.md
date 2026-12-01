# A deploy runs Prisma ORM's migrate to the database's ref, and shows what the ORM says

Status: built and merged in the pull request that carries this spec. The ORM version update and TML-3999 are separate.

## The decision

Composer manages a Prisma ORM database in one way, which fits in one sentence:

> On every deploy, for every ORM database, Composer runs the equivalent of `prisma db migrate --to <targetRef>` against the database it provisioned, and shows the ORM's result as the ORM wrote it.

A deploy never changes a database's policies. When a ref's policies change, whoever administers the database applies them by hand with the ORM's own command.

Composer makes no decision of its own about whether a migration is needed, and writes no advice of its own about a migration failure. The ORM decides what to do, and the ORM explains what went wrong.

## At a glance

The app declares the ref on the database node. It is an input, so an app can compute it from the environment name:

```ts
export default appRoot('shop', ({ environment, provision }) => {
  const db = provision(
    postgres({
      name: 'database',
      contract,
      config: './prisma.config.ts',
      targetRef: resolve([environment.name], ([name]) => (name === 'dev' ? '@contract' : name)),
    }),
    { id: 'database' },
  );
  provision(api, { id: 'api', deps: { db } });
});
```

A pull request tightens production's ref and merges. The database still records the defaults:

```text
$ prisma deploy
…
✘ [DEPLOY.ENGINE_FAILED] Alchemy could not deploy the app.
shop.database: Composer ran prisma db migrate --to production on this database.
MIGRATION.POLICY_MISMATCH: The ref's policies differ from the database's
  why: production declares change: migrate; the database has change: migrate, reconcile.
→ Nothing runs while production declares policies that differ from the database's. Report the difference to whoever owns the database.
```

Whoever administers the database applies the new policies by hand, with the ORM's command and the deployed database's connection string:

```text
$ prisma db migrate --to production --permit-policy-change --db "$PRODUCTION_DATABASE_URL"
✔ Policies updated: change: migrate
```

The next deploy finds the ref and the database in agreement, and runs as usual.

The exact wording of every ORM line above comes from the ORM and changes when the ORM changes it. Composer writes only the `Composer ran …` line.

## Purpose

A user who deploys an app with Composer must be able to act on a database problem the way the ORM's own documentation tells them to. That needs two things Composer does not give today:

1. **The ORM's whole error.** Today a failed migration reaches the user as one line, `OrmMigrationError: Prisma ORM migrate (RUNNER_FAILED): <code>: <summary>`. The ORM's reason, its recovery steps and its docs link are dropped. For a missing migration path Composer substitutes its own advice, which is how an agent on 2026-10-15 came to propose resetting a shared development database: Composer's text scoped `prisma db update` to "iterating locally".
2. **Behaviour the ORM's documentation describes.** The ORM's continuous-deployment model is one command, `prisma db migrate --to <ref>`, run on every deploy, with the ref kept by the user in the repository. The ORM decides whether anything needs doing. Composer instead decides for itself whether to run the migration at all, and migrates to the commit's contract unless a ref is named. So the ORM's documentation does not describe what Composer does, and a ref's policies cannot work: Composer's own "already at the target" checks never look at them, so a change to policies alone would never deploy. Composer therefore refuses any ref that declares policies (`TARGET_REF_POLICIES_UNSUPPORTED`), as a stopgap until this design replaces it.

The fixed part of this design is that purpose. The mechanism below is our best effort and open to challenge while building.

## Behaviour

### What a deploy runs

- Every deploy and every `prisma dev` converge runs the ORM's migrate for every ORM database node, whether or not anything in the repository changed. The ORM finds out whether anything is pending and does nothing when nothing is.
- Composer's two checks of its own are deleted: the deploy engine no longer skips the migration step because the node's target is unchanged since the last deploy, and Composer no longer reads the marker to decide that the database is already at its target (`decideMigrationAction`, `isAtTargetRef`).
- The target is the node's `targetRef`, which is required. It accepts a ref name or `@contract`, the ORM's name for the commit's own contract. It accepts nothing else `prisma db migrate --to` takes: `@empty` would let a mistake in the app's code empty a database, and a hash or a migration directory name in an app's code is a ref kept in the wrong place. Composer reads a named ref with the ORM's own ref reader and hands it to the ORM whole, including its `policies`.
- A ref that is behind the commit's contract is the user's to notice. The deploy migrates the database to the ref, as asked, and the services deploy with code built against the commit's contract. Composer does not compare the two. The ORM's model allows a ref to trail the code on purpose, and the pull request that changes the contract is where the ref moves.
- Composer never passes the ORM's `permitPolicyChange`. When a ref's policies differ from the database's, every deploy of that environment fails with the ORM's `MIGRATION.POLICY_MISMATCH` and changes nothing, schema migrations included, until whoever administers the database applies them by hand. This window is accepted: a policy change is rare, and applying one is a decision a person makes, not a side effect of a merge.
- The input accepts a deploy-time value, such as a `resolve()` result over `environment.name` or a root input field. Load resolves such values only inside a resource's `props`, and `targetRef` sits beside them today, so it moves into `props`.
- Composer gives the ORM the command it ran: the config path, the `--to <targetRef>` argument, and that the database was given explicitly. The ORM builds the commands it advises from that, so an advised re-run keeps `--to <targetRef>`. Without it, a user who copies the advised command would migrate the database to the commit's contract instead of to the ref.
- Only a failure to connect is retried. An error the ORM returns or throws is the result and fails the deploy at once. Today every error but Composer's own is retried for about a minute.

### What the user sees

- **On failure**, the deploy fails with `DEPLOY.ENGINE_FAILED`, and under it the ORM's error in the ORM CLI's own layout: its code and summary, its `why`, one `→` line per next action, and its docs link when it has one. Above the ORM's error, Composer prints one line naming the database's address and the command it ran, with the arguments it used: `<address>: Composer ran prisma db migrate --to <targetRef> on this database.` That line is the whole of Composer's own text. It is the message of the error the Prisma Cloud extension fails the migration step with; the ORM's error is that error's cause.
- **On success**, the deploy prints the ORM's own summary as its own line naming the migration step (`<address>.migration: <summary>`), such as the ORM's count of migrations applied. When nothing was pending, it prints nothing extra.
- The same text reaches all four places a converge failure is reported today: the `prisma deploy` output, the `prisma dev` rebuild message, the `--report` file, and the Prisma Cloud build's error message. The 1000-character cap on a failure's text is removed from the first three. Only the copy sent to the Prisma Cloud build is shortened, to fit its 5000-character error message, and it is shortened from the middle of the `why`, so the next actions at the end survive.
- The ORM's advice names its binary as `{bin}`. Composer writes `prisma` there, because Composer's commands run in the same `prisma` CLI.

### How the error travels

A converge failure reason today carries only a tag and a message, so the ORM's `why`, next actions and docs link are lost on the way. Instead, a reason keeps the structured error a provider failed with, whatever product its code belongs to, and the framework CLI renders it in the shared layout. A reason gains these optional fields, each plain data so it survives the `--report` file: `code`, `summary`, `why`, `fix`, `nextActions` (a list of strings), `docsUrl`, and `cause` (another reason, for the ORM's error under Composer's line). Every string in them passes through the same redaction as the message does today. This is general: it serves any provider that fails with a structured error, and the framework learns nothing about Prisma ORM. The Prisma Cloud extension adds only the `Composer ran …` line, which it knows because it ran the command.

### Errors Composer still raises itself

Composer checks a few things before the ORM runs, and keeps its own errors for them: the emitted `contract.json` that `prisma.config.ts` names cannot be read, it has no storage hash, or its hash differs from the contract the node was declared with. Everything after that, including a ref that cannot be read, is the ORM's error.

## Non-goals

- **Composer never runs `db update`, `db init` or `db sign`.** A deploy only migrates. A later extension might run `db update` on a database whose node asks for it; this design must leave room for that and does not build it.
- **Composer never writes a ref.** The user keeps refs, as the ORM's workflow describes. Moving a ref in a pull request is the user's job, exactly as it is for any pipeline that runs `prisma db migrate --to <ref>`.
- **A deploy never changes a database's policies.** Composer has no consent setting, on the node or on `prisma deploy`. A setting on the node would stay in place after the change it was meant for, so every later edit to the ref's policies would be applied on merge without anyone deciding it. Applying a policy change is a manual step for whoever administers the database, with the ORM's `prisma db migrate --to <ref> --permit-policy-change --db <url>`.
- **No error or advice ever suggests `--permit-policy-change`**, and none suggests changing a policy. This follows the ORM's decision, for the same reason: an agent that has just been refused acts on whatever the error offers it.
- **No table that maps ORM error codes to Composer advice.**
- **`migration plan --to <ref>` is the ORM's and is unchanged.**
- **No release** is part of this work.

## Cross-cutting requirements

- **Layering.** The framework CLI renders structured errors from any provider and learns nothing about the ORM. Everything that names the ORM stays in the Prisma Cloud extension.
- **Secrets.** The ORM's error text passes through Composer's existing redaction like any other converge output.
- **Unchanged deploys stay unchanged.** Running the migration step on every deploy must not redeploy the services that use the database. Today it would: the connection string a service receives is built from the migration step's result, to make the service wait for it, and the deploy engine treats a value built from a step that will run as possibly changed. The fix is the one prisma/composer#446 made for services that read another service's URL. The connection string comes from the database alone, so it is known while planning. The service's deployment waits for the migration through its `app` setting, which the engine treats as unchanged while its value is unknown. The migration step itself reports a change on every deploy, so it always runs.
- **Cost.** Every deploy opens one connection per ORM database, including deploys that change nothing.

## What must be true of the ORM first

The ORM version Composer pins, 8.0.0-rc.25, still prints advice that suggests changing a policy. The corrected text (prisma/orm#31214) is only in later development builds. This work needs an ORM release that carries it, and the version update in Composer, which also brings the change that makes the ORM's packages peers of each other (prisma/orm#31204). This work starts no release. (2026-12-02: the move to ORM 8.0.0-rc.26, branch `compat/orm-main`, does that update.)

## Database URLs in advised commands

A Composer app's `prisma.config.ts` names no database connection. The ORM's config already allows that. The placeholder connection (`postgres://localhost:5432/placeholder`) is removed from Composer's examples, shared modules and test fixtures. A user who runs a database command without `--db` is then told that a connection is required, instead of failing to connect to an address that does not exist.

In a deploy, Composer tells the ORM the database was given explicitly, because Composer supplies it. The ORM's advised commands then carry `--db <url>`.

A separate ORM change, prisma/orm#31268, not needed by this project's deploys: when the config names no connection, the ORM prints `--db <url>` in every command it advises that connects to a database. Today it does so only when `--db` was given, so a command that never connects, such as `migration plan`, advises a `db migrate` without it.

## A separate ORM bug

TML-3999. `db migrate` refuses a database that is already at the target when its recorded contract is not a point in the migration chain, for example after `prisma db update` on a local database. It should do nothing and succeed: a database already in the desired state needs no migration. We treat this as an ORM bug, fixed independently of this project, because Composer's job is to delegate to the ORM, so Composer adds no check of its own to work around it.

## Upgrading an existing app

No Composer example or app declares a ref today, so this is a breaking change. After upgrading, the app no longer type-checks until each ORM database node has a `targetRef`. The user then creates each environment's ref once, as the ORM's setup for a pipeline-deployed database already requires: `prisma migration ref set production <newest migration>`, committed with the change. The first deploy afterwards finds nothing pending.

## Documents this changes

- Composer's decision record on the deploy migration step (that data dependencies carry a Prisma ORM contract) is rewritten: the deploy runs the ORM's migrate to the node's ref on every deploy and shows the ORM's result. It also stops saying that a deploy guarantees the database is at the code's contract; the deploy now guarantees the database is at the ref. Its current text describes Composer's own no-op check, the default to the commit's contract, Composer's refusal text for a missing path, and the stopgap refusal of refs with policies. See [adr-changes.md](adr-changes.md).
- Composer's decision record on structured errors: a converge failure reason carries the provider's structured error, whose code may belong to another product. See [adr-changes.md](adr-changes.md).
- Composer's guides (`docs/guides/building-an-app.md`, `docs/guides/deploying.md`), the `prisma-composer-core-concepts` skill and the local development domain doc, wherever they describe the migration step or name `MIGRATION_PATH_NOT_FOUND`.
- In the ORM repository, the `prisma-8` skill's "deploy-first loop" in `references/migration-model.md` says Composer's deploys migrate "to the contract emitted at build time". It must say they migrate to the node's ref. That change goes to the ORM in its own pull request.

## Project done when

- A deploy to a ref whose policies differ from the database's fails with the ORM's `MIGRATION.POLICY_MISMATCH` and its `why`, and changes nothing. After whoever administers the database applies the policies with the ORM's command, the next deploy succeeds. Shown in an integration test and once against Prisma Cloud.
- A deploy to a ref that declares policies the database already has runs as usual, with the database's policies enforced.
- A deploy with nothing pending runs the ORM's migrate, applies nothing, and redeploys no service.
- The off-graph case from the 2026-10-15 incident, replayed, shows the ORM's `MIGRATION.MARKER_MISMATCH` with its why and its next actions, and no Composer advice.
- A command the ORM advises after a failed deploy carries `--to <targetRef>`.
- An ORM refusal fails the deploy without a retry delay.
- A long ORM error reaches the Prisma Cloud build's message with its next actions intact.
- `targetRef` computed from `environment.name` deploys, and `@empty` is refused when the node is declared.
- Each item above has a test that fails when the behaviour breaks.
- `TARGET_REF_POLICIES_UNSUPPORTED`, `MIGRATION_PATH_NOT_FOUND`, `RUNNER_FAILED`, `noPathRefusal`, `decideMigrationAction` and `isAtTargetRef` are gone.
- The examples declare refs and deploy.
- No `prisma.config.ts` in Composer names a placeholder connection.
- The documents listed above say what this spec says.

## Smaller decisions taken while writing the spec, open to challenge

- The prop keeps its current name, `targetRef`, and becomes required. Renaming it would break every app a second time for no gain.
- `targetRef` accepts a ref name or `@contract`, so `prisma dev` can target the commit's contract. Every other form is refused when the node is declared.
- A new database whose ref declares policies fails its first deploy with the ORM's `MIGRATION.POLICY_MISMATCH`, because a database with no recorded policies has the defaults. Whoever administers the database runs the same manual command as for any policy change, which also applies the migrations. This follows from policies being applied by hand and gets a paragraph in the deploy guide. A module that provisions its own database, and a preview environment whose ref declares policies, behave the same way.
- The person who applies a policy change is "whoever administers the database", meaning whoever holds the deployed database's connection string. The glossary's "owner" of a database is its owning Module, so the docs do not call this person the owner.
- Success shows the ORM's summary on the migration's step line. Nothing else Composer prints changes on success.
- The work is one pull request: the parts depend on each other (refs with policies are only safe to accept once a deploy passes them to the ORM on every run, and the ORM's errors are what make a policy refusal readable).

## Alternatives considered

- **Keep Composer's own checks and teach them about policies.** This was the earlier plan. Rejected: it makes Composer keep a copy of a decision the ORM already makes, and every new ORM feature would need the copy updated.
- **Default the ref to the environment name, or to `production`.** Rejected in favour of an input the app wires itself: a default either breaks environments that have no ref file or migrates every environment to production's ref.
- **Make the ref optional, migrating to the commit's contract without one.** Rejected: the ORM's model is that a deploy migrates to a ref the team commits to; an optional ref keeps today's behaviour, which the ORM's documentation does not describe.
- **A `permitPolicyChange` input on the database node**, wired per environment. Rejected: it stays in place forever, so any later change to the ref's policies would be applied on merge without anyone deciding it.
- **A `prisma deploy --permit-policy-change` flag.** Rejected: it would put an ORM concept into Composer's core command, and a flag in a pipeline's configuration stays on just as the node input would.
- **Composer writes the ORM's why and advice into the error's message.** This is what the unfinished branch `tml-3726-show-orm-migrate-errors` does. Rejected in favour of carrying the structured error, because the message approach makes the Prisma Cloud extension format text for every reporting path, and every other provider's structured errors would still lose their why and fix.
- **Composer's own advice for each ORM error code.** Rejected: the ORM knows better than Composer how to deal with its own failures.
