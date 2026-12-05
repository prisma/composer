/** The `raw-postgres` node kind's descriptor: one Prisma Postgres Database (plus its Connection), warmed before any consumer deploys. */

import type { NodeDescriptor } from '@internal/core/config';
import type { Lowering } from '@internal/core/deploy';
import * as Effect from 'effect/Effect';
import { postgresDatabase } from './declared-resources.ts';
import type { ResolvedCloudOptions } from './shared.ts';

/**
 * One Database per module-provisioned postgres resource — `id` is the
 * module provision id, so a resource shared by several consumers is created
 * exactly once.
 */
export function rawPostgresDescriptor(o: () => ResolvedCloudOptions): NodeDescriptor {
  const lowering: Lowering = ({ address, application, graph }) =>
    Effect.gen(function* () {
      const { databaseId, url } = yield* postgresDatabase({
        address,
        app: graph.root.id,
        application,
        region: o().region,
      });
      // No `url` on the entity: a Postgres connection string is not a public
      // endpoint. `url` on an entity means publicly reachable BECAUSE the
      // descriptor said so — core has no rule that could infer it, and the
      // same key means the opposite thing here as it does on compute.
      return {
        outputs: { url },
        entities: [{ kind: 'postgres-database', id: databaseId }],
      };
    });
  return Object.assign(lowering, { kind: 'resource' as const });
}
