/**
 * The app's configuration. The `composer` section is its control-plane config
 * (ADR-0017), read by `prisma deploy`, `prisma dev` and the `destroy` and `log`
 * operations of `@prisma/composer/control`, and never imported by app code. Its static imports are the one place the
 * extensions' /control entries (provisioning, bundlers, alchemy) enter the
 * deploy; they resolve from this app's own dependencies.
 *
 * The section holds the app's root as `app`: a small blob-store app backed by
 * a raw `bucket()` resource (a Prisma Object Store bucket with minted S3
 * credentials). The blobs service declares `deps: { store: bucket() }`, the
 * same `s3` kind the storage module's `s3()` helper uses, so a raw bucket is a
 * drop-in wherever a storage emulator's store port would be wired.
 */

import { appRoot } from '@prisma/composer';
import { defineConfig as composer } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { bucket } from '@prisma/composer-prisma-cloud';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';
import blobsService from './src/blobs/service.ts';

export default definePrismaConfig({
  composer: composer({
    app: appRoot('bucket-example', ({ provision }) => {
      const store = provision(bucket({ name: 'files' }));
      provision(blobsService, { deps: { store } });
    }),
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
  }),
});
