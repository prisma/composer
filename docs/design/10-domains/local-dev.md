# Local dev (`prisma dev`)

`prisma dev` runs a whole app on one machine, with no cloud account. It has to behave like a deploy, or testing an app locally would say little about how it behaves once deployed.

This document explains how `prisma dev` stays close to a deploy, and where it differs. [Running locally](../../guides/running-locally.md) is the guide to its commands, options and output.

## `prisma dev` runs the deploy pipeline with the platform replaced

`prisma dev` loads the app, assembles its services and hands the resulting resources to Alchemy, with the same code as `prisma deploy`. Only the last step differs. An Alchemy resource is created by a *provider*, and for `prisma dev` an extension supplies local providers in place of the ones that call the platform ([ADR-0041](../90-decisions/ADR-0041-local-dev-runs-the-deploy-pipeline-against-local-providers.md)).

The replacement happens there because an app can contain any number of kinds of node, but all of them become the same few resources. A new kind of node, from Composer or from anyone else, runs locally without extra work. The storage, streams and email modules are made of services and databases, so they run their real code.

By default a service also runs the artifact it would be deployed with. The exception is a service whose build adapter declares a dev server, such as `next dev`. It runs that instead, with the same configuration ([ADR-0056](../90-decisions/ADR-0056-prisma-dev-runs-a-service-with-its-build-adapters-dev-server.md)).

## Each Prisma Cloud resource has a local stand-in

| Resource | Under `prisma dev` |
| --- | --- |
| Project | a record of the app's name |
| App, Deployment | a process on this machine, run by the Compute emulator |
| EnvironmentVariable | a stored value, given to the process when it starts |
| Database, Connection | a real Postgres server from `@prisma/dev`, run by the Postgres emulator |
| Bucket, BucketAccessKey | a folder of files, served over the S3 protocol by the bucket emulator |
| CustomDomain | nothing: each service is reached at its `localhost` URL |

Some of Composer's own resources need no stand-in. Migrations run for real against the local database, every time the app is applied, and the keys that Composer generates are generated locally.

Objects in a bucket are plain files, at paths that match their keys. A developer can open them, and a file copied into the folder is in the bucket.

## The emulators are shared by the machine and know nothing about Composer

Applying the app's resources is a task that ends, but the services have to keep running afterwards. So the providers start no processes themselves. They ask an *emulator*, a background process that keeps running, and there is one for services, one for databases and one for buckets.

Each emulator serves every app on the machine. It holds *instances*: a service's process, a database or a bucket. The emulator gives an instance a generated ID, and whoever created it uses that ID from then on. Composer adds labels, such as the app's name, only so that a person can tell the instances apart. An emulator that understood apps would have to decide whether two checkouts of one repository are the same app, and it did once get that wrong: they overwrote each other's data ([ADR-0052](../90-decisions/ADR-0052-composer-maps-its-nodes-to-emulator-instances-per-directory.md)).

An instance keeps its port until it is deleted, even while it is stopped. Other services have the port in their configuration, and restarting the app does not rewrite it. If the port changed, they would call the old one.

## Each directory and environment has its own copy of the app

Two checkouts of an app can run at the same time, and so can two environments in one directory, such as `dev` and a clean `test`. Each copy has its own processes, ports, databases and buckets.

Composer keeps a record for each environment in the directory's `.prisma-composer/dev` folder. It lists which instance belongs to each node of the app. That record is the only link between the two: no code looks for an instance by its labels. It is also how `prisma dev url` and `prisma dev stop` find a running app without loading it.

If an emulator has lost an instance, the next start creates it again, empty, and asks for the same port. If something else has taken the port, the instance gets another one and `prisma dev` says so.

## A service is ready only when it answers

`prisma dev` reports that an app is ready once every service accepts connections, so each URL it prints works. If a service exits first, or takes too long, the start fails and names the service and its log. A service that receives no requests, such as a scheduler, declares that it does not listen, and is ready as soon as its process starts.

A service never has two processes. A new start replaces one that is still under way, and waits for the old process to exit. If a service crashes later, the emulator restarts it after a delay, and gives up when it keeps crashing.

Restarting an app needs one step that a deploy does not. When `prisma dev` ends, it stops the app's processes, but nothing about the app's resources has changed. At the next start Alchemy finds nothing to do, and the services would stay stopped. So `prisma dev` also asks the emulators to start every stopped service and database of the app.

## Ending a session stops the app and keeps its data

| What | How long it lasts |
| --- | --- |
| Services and database servers | until `prisma dev` ends. With `--detach`, until `prisma dev stop`, or the end of a later `prisma dev` that takes the app over |
| Data, ports and the record of instances | until `prisma dev --fresh`, which deletes one app's copy in one environment |
| Emulators | across sessions and apps. One is replaced when a different Composer version needs it |

Two versions of Composer that share the emulators therefore keep replacing each other's. `PRISMA_COMPOSER_EMULATORS_DIR` gives a checkout its own set.

## A missing required value stops the start

`prisma dev` reads configuration and secrets from the sources listed in `prisma.config.ts`, which by default means the shell. If a service needs a value that is missing, `prisma dev` stops before it starts any service and names what is missing. It never makes up a secret: a service can't tell an invented key from a real one, and fails later in a way that does not point to the cause ([ADR-0058](../90-decisions/ADR-0058-prisma-dev-reads-secrets-from-the-app-secrets-and-never-invents-them.md)).

When a value changes, the next `prisma dev` restarts the services that read it. To notice a change, Composer stores a keyed hash of each value, not the value itself.

This is one place where a local app differs from a deployed one. Locally, a service gets only the platform variables its own input names. On Prisma Cloud, every service in an environment gets all of them ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).

## An edit is applied to the running app, or restarts `prisma dev`

`prisma dev` watches each service's build output and the files that define the app. It does not build the app's code ([ADR-0005](../90-decisions/ADR-0005-users-build-the-framework-assembles.md)), except that a dev server does its own building. When something changes, it applies the app again, and Alchemy limits the work to what is different.

Each time, the app is loaded in a new worker thread. Node and Bun keep an imported file in memory, so a thread that had already loaded the app would not see the edit ([ADR-0067](../90-decisions/ADR-0067-prisma-dev-converges-in-a-worker-thread.md)).

The main thread loads the app only once, at the start, and some edits make what it holds wrong: adding or removing a node, changing how a service is built, changing which platform variables the app reads, or editing `prisma.config.ts`. For those, `prisma dev` restarts itself ([ADR-0049](../90-decisions/ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md)). An edit that fails to apply is reported, and `prisma dev` keeps watching.

## What local dev does not do

- **Multipart uploads.** The bucket emulator refuses them.
- **Cleaning up after a deleted checkout.** Its instances keep their data and ports, and no command removes them yet.
- **Connecting a local service to resources in the cloud.** That would need an account, which `prisma dev` is meant to do without.
- **Running on Windows.**

## Related

- [Running locally](../../guides/running-locally.md): how to use `prisma dev`.
- [ADR-0053](../90-decisions/ADR-0053-dev-url-dev-stop-and-emulator-list.md): why `dev url`, `dev stop` and `emulator list` work as they do.
- [Deploy commands](deploy-cli.md#the-pipeline): the pipeline that `prisma dev` shares.
- [How an app becomes Prisma Cloud resources](../05-prisma-cloud/alchemy-lowering.md): the resources that the local providers replace.
