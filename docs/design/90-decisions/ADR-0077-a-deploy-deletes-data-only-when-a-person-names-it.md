# ADR-0077: A deploy deletes a database or a bucket only when a person names it

## Decision

A deploy works out its plan first. If applying the plan would delete a database or a bucket that still exists, the deploy changes no resource and asks about each one. It goes on only when each is named by its address:

```sh
$ prisma deploy
✘ [CLI.CONSENT_REQUIRED] This deploy would delete a database and all its data, so it stopped before changing any resource (environment: production):
- database shop.catalog (db_123)
…

$ prisma deploy --environment production --delete shop.catalog
```

A resource that an unfinished deploy left behind has the node's address and its own ID for a name, `--delete shop.catalog:db_100`, because the address stands for another resource now. It is the old one of a replacement, or an old row beside the one the code still declares, such as `catalog-db` beside `shop.catalog`. When the deploy would delete two at one address, for example those two rows after the entry was removed, both need the ID, and the address alone answers for neither. Agreeing to one never covers the other. A resource that the state names twice is asked about once.

In a terminal, the deploy asks one question per name, and the answer is `delete` or `delete shop.catalog`. Enter and `--yes` don't answer it. Without a terminal, only the flag does. A `--delete` that names something the deploy would not delete fails with `CLI.CONSENT_UNUSED`, before anything is applied. The rule holds in every environment.

One case has no answer. If the plan would delete a database or bucket that the app goes on using, the deploy fails with `DEPLOY.LIVE_DATA_AT_RISK`, whatever flags it was given.

## Reasoning

**A deploy deleted live databases without asking.** A node's address is its identity ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)), so renaming a database, moving it into another module or taking it out made the next deploy delete it. Deploying another folder, an old branch or another app under the same name did the same. A setting could do it too: a changed region made the deploy replace the live database of a user, and nothing said so before it happened ([prisma/composer#500](https://github.com/prisma/composer/issues/500)).

**The person names the resource, not the risk.** A general "yes" is given by habit, by a script and by a coding agent. An address says which data the person has thought about, and it is wrong as soon as the plan holds another one. This is Prisma ORM's form for the same question, `prisma db update --delete User.nickname`, and the CLI engine provides it.

**What counts is the data, not the word in the plan.** Alchemy keeps a replaced resource under the row of its replacement and deletes it after the apply, so a plan can delete a database without listing a deletion. The check therefore looks at every generation of every row, with its own type, and asks the platform about each through the provider that would delete it:

| Plan | What it deletes |
| --- | --- |
| a deletion | the row and its earlier generations |
| a deletion of a row with `retain` | nothing |
| a replacement that resumes | the earlier generations |
| any other replacement | the row and its earlier generations |
| anything else on a row that was replaced | the earlier generations |

One that is gone from the platform is not lost, so it isn't asked about. A row without attributes, left by an interrupted create, is looked up exactly as Alchemy's delete looks it up. Otherwise such a row would stop every later deploy. If the platform doesn't answer, the deploy fails.

**A resource in use is refused without a question.** A leftover row can name the database the app is using. A person who sees "delete the earlier database of `shop.catalog`" and agrees would then lose the live one. So before it asks, the deploy compares what it would delete with what stays anywhere in the plan. For a node that has no resource yet, or whose resource is gone, it asks the provider what is at the node's address, because the provider would take that one. No flag and no printed command gets around this refusal. When a changed setting would replace a resource with itself, the text names the setting. Otherwise the deploy state is wrong, and the text says which row and who can correct it.

**Three parts protect a live resource, each where it knows most.**

1. Prisma Cloud's own state store reads the row of an unfinished database replacement as the row of the one live database, so such a deploy goes on without a question ([ADR-0048](ADR-0048-prisma-cloud-resources-come-from-the-upstream-alchemy-provider.md)).
2. This check sees every other state, a state layer of the user's own included. It asks, or refuses a resource in use.
3. The providers of Database and Bucket still never delete a row that the deploy treats as live. That is the last stop, for what the first two miss. They no longer keep an older database that a person agreed to delete.

**The state is read once more after the answer.** The plan is only as good as the lease, and a laptop can sleep while the question is open. Alchemy can write to the platform before it touches the state again, so the deploy itself reads it, and a lost lease stops it there.

## Which resources ask

The extension says which of its resource types hold data, as `dataResources` on its descriptor, and gives each stored row its address and platform ID. Core and the CLI name no target's types. A type that nobody lists is deleted without a question, so a test compares the types that Prisma Cloud's providers register with the listed ones and a list of types without data. For Prisma Cloud:

| Resource | Asks | Why |
| --- | --- | --- |
| Database, Bucket | yes | They hold what users stored. |
| Event streams (`streams()`) | through their store | The module keeps streams in the bucket or database it is given. |
| Generated secrets (`ServiceKey`, `S3Credentials`, `GeneratedParam`) | no | No row of a user is deleted. |
| Services, deployments, variables, connections, access keys, URLs | no | They hold no data, and the deploy makes them again. |

An extension with `providers` and without `dataResources` is refused with `DEPS.EXTENSION_INCOMPATIBLE` before anything is created, because the deploy could not know what to ask about. The type says this only in a comment: `ExtensionDescriptor` is an interface that others extend, and a union of two shapes would take that away.

`Prisma.Project` isn't listed. Deleting one would take every environment with it, but no release has ever declared one: all 51 versions published from 0.1.0 to 0.47.0 were checked.

## Commands that don't ask

- **`destroy`** deletes everything in the environment its caller names. That is what it is for.
- **`prisma dev`** converges on every save and holds local copies, which `--fresh` also deletes.
- **Deleting a preview's git branch** makes the platform remove the environment, without Composer.

## Consequences

- **A hosted build can't be given a flag.** The owner puts the address back and pushes, or somebody runs `prisma deploy --delete` once from a checkout. With neither, they delete the database by hand and start the build again. Deleting by hand counts as naming it. Its cost is that the database is gone at once, while the running app may still use it, so the refusal says that before the command.
- **The refusal is written to stand alone.** A hosted build shows only the failure's message. So the message holds the cause, the ways to keep the data and the commands, in that order, and the operation writes it, not the command. The command only says which addresses were named, and a refusal of the CLI engine that it can't read counts as naming none.
- **A database that a replacement left behind may still be in use.** Alchemy deletes the old one last, so after a replacement that stopped halfway the running app can still depend on it. The deploy compares only with its own plan and can't see that. So the message says it, asks the reader to check, and doesn't call the database unused. The owner's yes is not enough there: the message asks for certainty that the app doesn't use it, and sends whoever can't tell to Prisma support.
- **Allowing a deletion is a full deploy.** The printed command deploys whatever is checked out, so the message asks for the version that should be live. It repeats the environment, because an address is the same in every one of them and `prisma deploy` defaults to production.
- **Two apps with one name share a Project**, so the second one's deploy would delete the first one's data. The message names this cause and points to `--name`.
- **The `prisma` CLI must pass the flag on.** It defines its own `deploy`, which also deploys a folder without a config, and takes parts of Composer's command. Those must include its `statements`. Without them there is no `--delete`, and a deploy that would delete data ends in `CLI.INTERNAL_ERROR`: safe, but without a way out.
- **A flag left in a CI workflow is noticed.** Once the resource is gone, the next run fails with `CLI.CONSENT_UNUSED`.
- **A deploy that deleted and then failed is repeated without the flag.**
- **Previews ask too.** Core compares no environment's name with `production` ([ADR-0059](ADR-0059-a-deployment-environment-is-called-an-environment.md)), and a shared staging database matters as well. A preview whose database was renamed between two pushes stops.
- **A service that moves gets new generated secrets, and nothing asks.** For `auth()` this signs everybody out and makes the encrypted key rows unreadable.
- **Deleted services are not listed before the apply.** They show as steps when they are deleted.
- **After a refused deploy, `prisma deploy list` and the Console can leave the database out.** Prisma Cloud gets the app's topology before the plan, as in every deploy, so they show the nodes of the new code. The database is still there.
- **The environment's lease is held while somebody thinks** ([ADR-0045](ADR-0045-deploy-state-lives-behind-the-platform-state-api.md)). Other deploys of it fail at once and name the holder.
- **The converge contract is 3** ([ADR-0066](ADR-0066-deploy-runs-alchemy-in-process.md)). An app's older Composer would ignore the check and delete.
- **A database that becomes a bucket at the same address is not deleted**, so nothing asks. But the deploy state then holds the bucket, and nothing manages the database any more.
- **The check follows Alchemy's rules for what an apply deletes, and nothing at run time compares the two.** The tests do, on every deploy they make, and the skill for upgrading Alchemy names the code to compare.
- **Changed settings are shown with their values,** because what changed from what to what tells the reader how to go back. A value that is `Redacted` or that Composer knows as a secret is hidden.
- **The comparison with what stays needs known settings.** If a target's data resource depends on the output of another resource in the same deploy, the deploy can't look up what is at its address, and asks instead of refusing. No Prisma Cloud database or bucket does.

## Alternatives considered

- **Alchemy's `RemovalPolicy.protect()` on every database and bucket.** Rejected: it stops the plan, but lifting it takes two deploys, and its error speaks of Alchemy's resources.
- **`RemovalPolicy.retain()`.** Rejected: the database stays but leaves the deploy state, so it costs money and nobody manages it.
- **Let a person keep the database and take it out of the app.** Not solved here. Whoever wants to move a database to another app, or manage it by hand, can only put the entry back or delete the data. It needs a design of its own, and the open set of verbs leaves room for one.
- **An environment variable that gives consent, for hosted builds.** Rejected: it stays set and allows the next deletion too.
- **One flag that allows every deletion.** Rejected: it says nothing about what the person looked at, and it would end up in workflows.
- **Ask only in production.** Rejected: core doesn't know which environment matters.
- **Warn when the app's Composer is older, and go on.** Rejected: it would delete without asking under a CLI that documents the question.
- **Put the check in the target's providers.** Rejected: a provider sees one resource at a time, after the apply has begun. It can't list everything at once or compare a leftover with the rest of the plan.

## Related

- [ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md): why a new name is a new resource.
- [ADR-0043](ADR-0043-the-control-subpath-is-the-programmatic-deploy-surface.md): the operation's `answerQuestions`.
- [ADR-0044](ADR-0044-errors-are-structural-envelopes-with-dotted-namespace-codes.md): the codes.
- [deploying.md § When a deploy would delete data](../../guides/deploying.md#when-a-deploy-would-delete-data).
