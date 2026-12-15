/** A database's and a bucket's resources, declared once per lowering, whichever node asks first. */

import type { ProjectRegion } from '@internal/lowering';
import * as Prisma from '@internal/prisma-provider';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { fromLegacyId, legacyNodeResourceId } from '../legacy-resource-ids.ts';
import { PgWarm } from '../pg-warm-resource.ts';
import { resourceId } from '../resource-ids.ts';
import {
  asOwnRow,
  type CloudApplication,
  cloudApplicationOf,
  logicalIdProp,
  nodeDatabase,
  projectIdOf,
  validatePlatformName,
} from './shared.ts';

export type Declared<A> = WeakMap<CloudApplication, Map<string, A>>;

/** Runs `declare` the first time a lowering asks for `address`, and gives back its handles after that. The application hook runs once per lowering, so its handle keys one lowering. */
export function once<A>(
  declared: Declared<A>,
  application: unknown,
  address: string,
  declare: Effect.Effect<A, unknown, unknown>,
): Effect.Effect<A, unknown, unknown> {
  return Effect.gen(function* () {
    const handle = cloudApplicationOf(application);
    const byAddress = declared.get(handle) ?? new Map<string, A>();
    declared.set(handle, byAddress);
    const known = byAddress.get(address);
    if (known !== undefined) return known;
    const result = yield* declare;
    byAddress.set(address, result);
    return result;
  });
}

export interface DeclaredDatabase {
  readonly databaseId: Output.Output<string>;
  /** The direct connection string, once the database has been warmed. */
  readonly url: Output.Output<string>;
  /** The pooled connection string. Under `prisma dev`, whose emulator has no pooler, the direct one; a hosted database without one fails when this is read. */
  readonly pooledUrl: () => Output.Output<string>;
}

const databases: Declared<DeclaredDatabase> = new WeakMap();

/** A Postgres Database and its Connection, warmed so a first connect doesn't eat PPG's cold start (FT-5226). */
export function postgresDatabase(input: {
  readonly address: string;
  readonly app: string;
  readonly application: unknown;
  readonly region: ProjectRegion | undefined;
}): Effect.Effect<DeclaredDatabase, unknown, unknown> {
  const { address, app, application, region } = input;
  return once(
    databases,
    application,
    address,
    Effect.gen(function* () {
      validatePlatformName('Connection', address);
      const { db, conn, url } = yield* nodeDatabase({
        id: address,
        address,
        app,
        application,
        region,
      });
      // `warm.url` is the same url, so whatever reads it waits for the warm.
      const warm = yield* PgWarm(resourceId(address, 'warmup'), { url }).pipe(
        fromLegacyId(legacyNodeResourceId(app, address, 'warm')),
      );
      return {
        databaseId: db.databaseId,
        url: warm.url,
        pooledUrl: () =>
          Output.map(Output.all(warm.url, conn.pooledConnectionString), ([direct, pooled]) => {
            if (pooled !== undefined) return Redacted.value(pooled);
            if (cloudApplicationOf(application).branchless) return direct;
            throw new Error(
              `prisma-cloud: the connection "${resourceId(address, 'connection')}" of database "${address}" has no pooled connection string, so DATABASE_URL_POOLED and the template's <KEY>_URL_POOLED have no value. Prisma Postgres gives one for every database; report this to Prisma.`,
            );
          }),
      };
    }),
  );
}

export interface DeclaredBucket {
  readonly bucketId: Output.Output<string>;
  readonly endpoint: Output.Output<string>;
  readonly bucket: Output.Output<string>;
  readonly accessKeyId: Output.Output<string>;
  readonly secretAccessKey: Output.Output<string>;
}

const buckets: Declared<DeclaredBucket> = new WeakMap();

/** A Prisma Object Store Bucket and its read-write access key, the reveal-once carrier of its credentials. */
export function objectBucket(input: {
  readonly address: string;
  readonly app: string;
  readonly application: unknown;
}): Effect.Effect<DeclaredBucket, unknown, unknown> {
  const { address, app, application } = input;
  return once(
    buckets,
    application,
    address,
    Effect.gen(function* () {
      validatePlatformName('Bucket', address);
      const { branchId } = cloudApplicationOf(application);
      const bkt = yield* Prisma.Bucket(resourceId(address), {
        project: projectIdOf(application),
        name: address,
        ...(branchId !== undefined ? { branchId } : {}),
        ...logicalIdProp(application, address),
      }).pipe(asOwnRow, fromLegacyId(legacyNodeResourceId(app, address, 'bucket')));
      const key = yield* Prisma.BucketAccessKey(resourceId(address, 'accesskey'), {
        bucket: bkt.bucketId,
        name: address,
        role: 'read_write',
      }).pipe(fromLegacyId(legacyNodeResourceId(app, address, 'key')));
      return {
        bucketId: bkt.bucketId,
        endpoint: key.endpoint,
        bucket: key.bucketName,
        accessKeyId: key.accessKeyId,
        secretAccessKey: Output.map(key.secretAccessKey, (v) => Redacted.value(v)),
      };
    }),
  );
}
