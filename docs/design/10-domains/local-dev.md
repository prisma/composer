# Local dev (`prisma dev`)

`prisma dev` runs a whole app on one machine, with no cloud account. It has to behave like a deploy, or testing an app locally would say little about how it behaves once deployed.

This document explains how `prisma dev` stays close to a deploy, and where it differs. [Running locally](../../guides/running-locally.md) is the guide to its commands, options and output.

## `prisma dev` runs the deploy pipeline with the platform replaced

`prisma dev` loads the app, assembles its services and hands the resulting resources to Alchemy, with the same code as `prisma deploy`. Only the last step differs. An Alchemy resource is created by a *provider*, and for `prisma dev` an extension supplies local providers in place of the ones that call the platform ([ADR-0041](../90-decisions/ADR-0041-local-dev-runs-the-deploy-pipeline-against-local-providers.md)).

Providers are the right thing to replace because there are few of them. An app can contain many kinds of node, but on Prisma Cloud they all become the same few resources. A new kind of node that uses those resources runs locally without extra work. The storage, streams and email modules are made of services and databases, so they run their real code. An extension with resources of its own has to supply local providers for them, or `prisma dev` refuses to start.

By default a service also runs the artifact it would be deployed with. The exception is a service whose build adapter declares a dev server, such as `next dev`. It runs that instead, with the same configuration ([ADR-0056](../90-decisions/ADR-0056-prisma-dev-runs-a-service-with-its-build-adapters-dev-server.md)).

## Each Prisma Cloud resource has a local stand-in

The services, databases and buckets are run by *emulators*, which the next section explains.

| Resource | Under `prisma dev` |
| --- | --- |
| Project | a record of the app's name |
| App, Deployment | a process on this machine, run by the Compute emulator |
| EnvironmentVariable | a stored value, given to the process when it starts |
| Database, Connection | a Postgres server from `@prisma/dev`, run by the Postgres emulator. All connections to it share one session, unlike on Prisma Cloud |
| Bucket, BucketAccessKey | a folder of files, served over the S3 protocol by the bucket emulator |
| CustomDomain | nothing: each service is reached at its `localhost` URL |

Some of Composer's own resources need no stand-in. Migrations run for real against the local database, every time the app is applied, and the keys that Composer generates are generated locally.

Objects in a bucket are plain files, at paths that match their keys. A developer can open them, and a file copied into the folder is in the bucket.

## The emulators are shared by the machine and know nothing about Composer

Applying the app's resources is a task that ends, but the services have to keep running afterwards. So the providers start no processes themselves. They ask an emulator, which is a background process that keeps running. There is one for services (the Compute emulator), one for databases and one for buckets, and by default every app on the machine shares them.

An emulator holds *instances*: a service's process, a database or a bucket. The emulator gives an instance a generated ID, and whoever created it uses that ID from then on. Composer adds labels, such as the app's name, only so that a person can tell the instances apart. An earlier version of the emulators did identify instances by app name. Two checkouts of one repository then had the same instances, and overwrote each other's data ([ADR-0052](../90-decisions/ADR-0052-composer-maps-its-nodes-to-emulator-instances-per-directory.md)).

A service or database keeps its port until it is deleted, even while it is stopped. Other services have the port in their configuration, and restarting the app does not rewrite it. If the port changed, they would call the old one.

## Each directory and environment has its own copy of the app

Two checkouts of an app can run at the same time, and so can two environments in one directory, such as `dev` and a clean `test`. Each copy has its own processes, ports, databases and buckets.

Composer keeps a record for each environment in the directory's `.prisma-composer/dev` folder. It lists which instance belongs to each node of the app. That record is the only link between nodes and instances: no code looks for a node's instance by its labels. It is also how `prisma dev url` finds a running node without loading the app.

If an emulator has lost an instance, the next start creates it again. A database comes back empty, while a bucket still has its objects, because they are files in the app's directory. A service or database asks for the port it had, and if something else has taken it, gets another one and `prisma dev` says so.

## A service is ready only when it answers

`prisma dev` reports that an app is ready once every service accepts connections, so each URL it prints works. If a service exits first, or takes too long, the start fails and names the service and its log. A service that receives no requests, such as a scheduler, declares that it does not listen, and is ready as soon as its process starts.

A service never has two processes. A new version of a service replaces one that is still starting, and waits for the old process to exit. A second request to start the same version waits for the first. If a service crashes later, the emulator restarts it after a delay, and gives up when it keeps crashing.

Restarting an app needs one step that a deploy does not. When `prisma dev` ends, it stops the app's processes, but nothing about the app's resources has changed. At the next start Alchemy finds nothing to do, and the services would stay stopped. So `prisma dev` also asks the emulators to start every stopped service and database of the app.

## Ending a session stops the app and keeps its data

| What | How long it lasts |
| --- | --- |
| Services and database servers | until `prisma dev` ends. With `--detach`, until `prisma dev stop`, or the end of a later `prisma dev` that takes the app over |
| Data, ports and the record of instances | until `prisma dev --fresh`, which deletes one app's copy in one environment. Removing a service from the app also deletes that service's port and record |
| Emulators | across sessions and apps. One is replaced when a different Composer version needs it |

If two checkouts use different Composer versions, each replaces the emulators the other started. `PRISMA_COMPOSER_EMULATORS_DIR` gives a checkout its own set.

## A missing required value stops the start

`prisma dev` reads configuration and secrets from the sources listed in `prisma.config.ts`, which by default means the shell. If a service needs a value that is missing, `prisma dev` stops before it starts any service and names what is missing. It never makes up a secret: a service can't tell an invented key from a real one, and fails later in a way that does not point to the cause ([ADR-0058](../90-decisions/ADR-0058-prisma-dev-reads-secrets-from-the-app-secrets-and-never-invents-them.md)).

When a value changes, the next `prisma dev` restarts the services that read it. To notice a change, Composer compares a keyed hash of each value, and Alchemy's local state holds the hash instead of the value. The Compute emulator does store each service's environment, secrets included, in a file only the user can read, so that it can restart the service.

This is one place where a local app differs from a deployed one. A *platform variable* is one the user sets on the platform, for services to read when they start. Locally, a service gets only the ones its own input names. On Prisma Cloud, every service in an environment gets all of them ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).

## An edit is applied to the running app, or restarts `prisma dev`

`prisma dev` watches the files that define the app, and the build output of each service written in code. Building that code is the author's job ([ADR-0005](../90-decisions/ADR-0005-users-build-the-framework-assembles.md)), or the dev server's if the service has one. When something changes, it applies the app again, and Alchemy limits the work to what is different.

Each time, `prisma dev` loads the app in a new worker thread, and applies it from there. Node and Bun keep an imported file in memory, so a thread that had already loaded the app would not see the edit ([ADR-0067](../90-decisions/ADR-0067-prisma-dev-converges-in-a-worker-thread.md)).

The process's main thread, which runs the session, loads the app only once, at the start. Some changes make what it holds wrong, such as adding or removing a node, changing how a service is built, changing a configuration value or which platform variables the app reads, or editing `prisma.config.ts`. For those, `prisma dev` restarts itself ([ADR-0049](../90-decisions/ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md)). Any other edit that fails to apply is reported, and `prisma dev` keeps watching.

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
