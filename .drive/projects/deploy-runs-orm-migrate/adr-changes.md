# Decision record changes (draft)

Draft text. It is applied to `docs/design/90-decisions/` when the work is built, together with the index lines. Each record is kept as one current record, so the changed sections are rewritten in place and the reversed positions move to "Alternatives considered".

## ADR-0022: Data deps carry a Prisma ORM contract; deploys run the ORM's migrate to the database's ref

### Replaces the part of "Decision" that begins "At deploy, the lowering gains a migration step" and ends before "Bare `postgres()` is unchanged"

At deploy, the lowering gains a migration step per `postgres` resource. Composer's whole behaviour towards the ORM is one sentence: **on every deploy, for every ORM database, Composer runs the equivalent of `prisma db migrate --to <targetRef>` against the database it provisioned, and shows the ORM's result as the ORM wrote it.** A deploy never changes a database's policies.

```ts
postgres({
  name: 'database',
  contract,
  config: './prisma.config.ts',
  targetRef: resolve([environment.name], ([name]) => (name === 'dev' ? '@contract' : name)),
});
```

`targetRef` is required and takes a ref name or `@contract`, the ORM's name for the commit's own contract. A **ref** is a committed file, `migrations/app/refs/<name>.json`, naming the contract the next deploy of an environment must reach, with any invariants and policies the database must have; the user keeps it, and a deploy never writes it. `targetRef` accepts a deploy-time value, so an app can compute it from the environment name.

When a ref declares policies that differ from the database's, the ORM refuses the migrate and nothing runs. Composer never gives the ORM the consent to write a ref's policies. The database's owner applies them by hand, with `prisma db migrate --to <ref> --permit-policy-change --db <url>`, and the next deploy proceeds. A consent setting on the node or the deploy would stay in place after the change it was meant for, so every later edit to the ref's policies would reach the database on merge without anyone deciding it.

The step runs on every deploy, whether or not anything in the repository changed, because only the ORM can tell whether anything is pending: the database may have been moved by hand, or the ref's policies may be the only change. Composer does not read the marker to decide, and the deploy engine does not skip the step when the node's props are unchanged.

When the ORM's migrate fails, the deploy fails with the ORM's error: its code, summary, why, next actions and docs link, preceded by one line Composer writes naming the database and the command it ran. Composer writes no advice of its own for a migration failure. It keeps its own errors only for what it checks before the ORM runs: the emitted contract `prisma.config.ts` names cannot be read, has no storage hash, or differs from the contract the node was declared with.

**The pipeline replays what was authored; it never authors.** A deploy only migrates. It never runs `db update`, `db init` or `db sign`.

### Replaces, in "Reasoning", the sentence beginning "Because the deploy guarantees the live database is at the contract's hash", and in "Consequences" the "three checkpoints" sentence

A deploy guarantees the database is at the node's ref, not at the contract the code was built against. A ref may trail the code on purpose, as the ORM's model allows, and keeping it current is the user's job in the pull request that changes the contract. The runtime binding still does no schema verification. The schema version is enforced at the type level and at Load; at deploy, what is enforced is the ref.

### Reasoning to add

The ORM's continuous-deployment model is one command, `prisma db migrate --to <ref>`, run on every deploy: the team states in the repository where each environment must be, and the ORM works out what to run and refuses anything the database's policies forbid. A deploy pipeline built that way is hard to set up wrongly, because it has nothing to decide. Composer follows that model exactly, so the ORM's documentation describes what a Composer deploy does, and every ORM feature that acts during a migrate, policies included, works in a Composer deploy without Composer changing.

### Alternatives to add

- **Composer decides whether to migrate.** Earlier versions compared the database's marker with the target and skipped the ORM when they judged the database already there, and the deploy engine skipped the step when the node's target was unchanged. Rejected: it copied a decision the ORM makes, never noticed a database moved by hand, and could not see a change to a ref's policies, so such a change never deployed.
- **The target defaults to the commit's contract.** Earlier versions migrated to the emitted contract unless `targetRef` was set. Rejected: the ORM's model is that a deploy migrates to a ref the team commits to.
- **Composer's own refusal text for a missing migration path.** Rejected: it lost the ORM's reason and offered `prisma db update` only for local iteration, which led an agent to propose resetting a shared development database whose correct fix was `db update`.
- **Refusing a ref that declares policies.** A stopgap until the deploy could pass policies and consent to the ORM; removed by this decision.
- **A consent setting on the database node, or a `prisma deploy` flag.** Rejected: either stays in place after the change it was meant for, so any later edit to a ref's policies would be applied on merge without anyone deciding it. A flag would also put an ORM concept into Composer's core command.

### Replaces the 2026-10-02 amendment's description of how a service waits for its database's migration

A service that uses an ORM database deploys only after that database's migration has completed. The database's `url` output is the connection string alone, so the deploy engine knows it while planning, and environment rows built from it do not wait for the migration. A separate `migration` output references the migration, and a service's deployment waits for it through its `app` prop, as it waits for the services it reads. The deploy engine treats an unresolved `app` as unchanged, so a migration step that runs on every deploy does not replace the deployment. A resource that reads `url` does not wait for the migration unless it also depends on the `migration` output. The same change goes into the example in `docs/design/03-domain-model/core-model.md`.

### Index line

ADR-0022 — Data deps carry a Prisma ORM contract: typed client binding, one contract per database via its config. Every deploy runs the ORM's migrate to the node's required `targetRef` (a ref name or `@contract`) and shows the ORM's result; a deploy guarantees the database is at the ref, which the user keeps current; a deploy never changes a database's policies, which the owner applies by hand; Composer decides nothing about whether to migrate and writes no migration advice of its own. Deploys are replay-only and never run `db update`, `db init` or `db sign`. *(Amended 2026-10-02: a service that uses a database deploys only after that database's migration has completed.)* *(Amended by ADR-0055: the binding also builds clients with the app's runtime options.)*

## ADR-0044: Errors are structural envelopes with dotted namespace codes

### Amendment line, at the top

Amended: a converge failure reason carries the structured error a provider failed with, and every place a converge failure is reported renders it in the shared layout. Its code may belong to another product, such as Prisma ORM's `MIGRATION.POLICY_MISMATCH`; such a code is not a Composer namespace and is not in the registry below.

### Consequence to replace "An engine failure carries `meta.reasons`, the tag and message of each error the engine failed with."

An engine failure carries `meta.reasons`, one per error the engine failed with. A reason holds the tag and message, and, when the error was structured, its `why`, `fix`, next actions and docs link, so the deploy output, the `prisma dev` rebuild message, the `--report` file and the platform build's error message show them. A reason's structured fields are plain data and pass through the same redaction as its message. A failure's text is not capped, except the copy sent to the platform build, which is shortened to fit that message's 5000 characters and keeps its next actions.

### Index annotation to add

*(Amended: a converge failure reason carries the provider's structured error, whose code may be another product's.)*
