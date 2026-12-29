/** The `raw-postgres` node kind's descriptor: one Prisma Postgres Database (plus its Connection), warmed before any consumer deploys. */

import type { NodeDescriptor } from '@internal/core/config';
import type { Lowering } from '@internal/core/deploy';
import { ENTITY_KINDS } from '@internal/lowering';
import * as Effect from 'effect/Effect';
import { postgresDatabase } from './declared-resources.ts';
import { databaseMigration } from './migrate-command.ts';
import type { ResolvedCloudOptions } from './shared.ts';

/**
 * One Database per module-provisioned postgres resource — `id` is the
 * module provision id, so a resource shared by several consumers is created
 * exactly once.
 */
export function rawPostgresDescriptor(o: () => ResolvedCloudOptions): NodeDescriptor {
  const lowering: Lowering = (ctx) =>
    Effect.gen(function* () {
      const { address, application, graph, node } = ctx;
      const { databaseId, url } = yield* postgresDatabase({
        address,
        app: graph.root.id,
        application,
        region: o().region,
      });
      const migration =
        node !== undefined && node.kind === 'resource'
          ? yield* databaseMigration(ctx, o().region, address, node)
          : undefined;
      // No `url` on the entity: a Postgres connection string is not a public
      // endpoint. `url` on an entity means publicly reachable BECAUSE the
      // descriptor said so — core has no rule that could infer it, and the
      // same key means the opposite thing here as it does on compute.
      return {
        // A consumer's deployment waits on every output of its producers, so it waits for the migration.
        outputs: { url, databaseId, ...(migration !== undefined ? { migration } : {}) },
        entities: [{ kind: ENTITY_KINDS.postgresDatabase, id: databaseId }],
      };
    });
  return Object.assign(lowering, { kind: 'resource' as const });
}
