# @internal/prisma-provider

The Prisma Cloud resources Composer deploys with: Project, Database, Connection, App, Deployment, EnvironmentVariable, Bucket, BucketAccessKey and CustomDomain.

Most of these files were copied from [`@alchemy.run/prisma`](https://www.npmjs.com/package/@alchemy.run/prisma), part of [Alchemy](https://github.com/alchemy-run/alchemy) (Apache License 2.0, Copyright 2026 Functionless Corp.). We started from version 2.0.0-beta.87 (commit `33c10dd55f5559beee2ec96b155c3a6429e44a93`, `packages/prisma/src`) and have modified some of the files; each one we changed says so in its first line. [LICENSE](LICENSE) and [NOTICE](NOTICE) are Alchemy's.

This copy is the source of truth for Composer. Fix a bug or add a field here, without waiting for an Alchemy release.

## Editing a copied file

Keep the copied files close to upstream, so that a change can be sent to Alchemy as a patch. Keep their names, structure, comments and code style, and leave unused code in place. Biome does not check them: `biome.jsonc` excludes `src/*.ts` and `src/internal/`. When you write a new file of our own there, add it back in `biome.jsonc`, as `src/Providers.ts` is.

The first time you change a copied file, add a first line that says we changed it. The licence requires it.

Deploy state stores the resource type ids (`Prisma.*`), the attribute names, and a fingerprint salted with `alchemy/Prisma.Deployment/triggers/v1`. Changing a type id or an attribute name breaks existing deployments' state, and changing the salt replaces every deployment.

## Comparing with upstream

```sh
node scripts/compare-prisma-provider.mjs                 # the version we copied
node scripts/compare-prisma-provider.mjs 2.0.0-beta.88   # another version
```

It lists the files we changed, with a diff of each, and the files only we have. The `upstream` field in `package.json` names the version it compares with by default. Update that field when you bring the copy up to a newer version.
