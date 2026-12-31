/** The `postgres` node kind's descriptor: a Postgres DB plus a migration step that runs the ORM's migrate to the node's `targetRef` on every deploy (ADR-0022). */

import type { NodeDescriptor } from '@internal/core/config';
import type { Lowering } from '@internal/core/deploy';
import { ENTITY_KINDS } from '@internal/lowering';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { fromLegacyId, legacyNodeResourceId } from '../legacy-resource-ids.ts';
import { resolveOrmConfig } from '../orm-config.ts';
import { targetStorageHash } from '../orm-migrate.ts';
import { OrmMigration } from '../orm-migration-resource.ts';
import { isPostgresResourceNode } from '../orm-postgres.ts';
import { targetRefProblem } from '../orm-target-ref.ts';
import { PgWarm } from '../pg-warm-resource.ts';
import { runPackPreflight } from '../preflight.ts';
import { resourceId } from '../resource-ids.ts';
import { nodeDatabase, type ResolvedCloudOptions, validatePlatformName } from './shared.ts';

/** The migration is a tracked `OrmMigration` Alchemy resource that runs on every deploy. */
export function postgresDescriptor(o: () => ResolvedCloudOptions): NodeDescriptor {
  const lowering: Lowering = ({ id, address, node, application, graph }) =>
    Effect.gen(function* () {
      const app = graph.root.id;
      validatePlatformName('Connection', address);
      const { db, url } = yield* nodeDatabase({
        id,
        address,
        app,
        application,
        region: o().region,
      });

      if (!isPostgresResourceNode(node)) {
        // The registry routes 'postgres'-typed resource nodes here, so this
        // is unreachable — but narrow explicitly rather than cast to read config.
        throw new Error(`postgres lowering received a non-postgres node (${id}).`);
      }
      const targetRef: unknown = node.props.targetRef;
      const problem = targetRefProblem(targetRef);
      if (problem !== undefined || typeof targetRef !== 'string') {
        throw new Error(`${address}: ${problem}`);
      }
      const currentContractHash = targetStorageHash(node.provides.__cmp.contractJson);
      const { migrationsDir } = yield* Effect.promise(() => resolveOrmConfig(node.config));

      // Every required-pack-head edge must name a pack the wired resource's
      // config actually carries, at the required head — checked before the
      // migration step exists, so a bad wiring fails the deploy here rather
      // than leaving a green deploy with a service missing its schema.
      yield* Effect.promise(() => runPackPreflight(graph));

      // Warm the DB first (FT-5226), then migrate against the now-warm url —
      // `warm.url` threads the ordering (PgWarm → OrmMigration).
      const warm = yield* PgWarm(resourceId(address, 'warmup'), { url }).pipe(
        fromLegacyId(legacyNodeResourceId(app, address, 'warm')),
      );

      const migration = yield* OrmMigration(resourceId(address, 'migration'), {
        address,
        url: warm.url,
        migrationsDir,
        currentContractHash,
        targetRef,
        configPath: node.config,
      }).pipe(fromLegacyId(legacyNodeResourceId(app, address, 'migrate')));

      // No `url` entity field: a connection string is not a public endpoint.
      return {
        outputs: {
          // From the database alone, so it is known while planning: the
          // migration runs on every deploy, and a url that waited for it
          // would replace every consumer's deployment each time.
          url,
          databaseId: db.databaseId,
          // A consumer's deployment waits on every output of its producers
          // through its `app` prop, so a service starts only after its schema.
          migration: Output.of(migration),
        },
        entities: [{ kind: ENTITY_KINDS.postgresDatabase, id: db.databaseId }],
      };
    });
  return Object.assign(lowering, { kind: 'resource' as const });
}
