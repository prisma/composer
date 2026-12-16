/** The `bucket` node kind's descriptor: one Prisma Object Store Bucket (plus its BucketAccessKey), provisioned before any consumer deploys. */

import type { NodeDescriptor } from '@internal/core/config';
import type { Lowering } from '@internal/core/deploy';
import { ENTITY_KINDS } from '@internal/lowering';
import * as Effect from 'effect/Effect';
import { objectBucket } from './declared-resources.ts';
import type { ResolvedCloudOptions } from './shared.ts';

/**
 * One Bucket per module-provisioned bucket resource — `id` is the module
 * provision id, so a resource shared by several consumers is created exactly
 * once. Its access key's attributes (endpoint, bucketName, accessKeyId,
 * secretAccessKey) become the four S3Config outputs consumers resolve by name.
 */
export function bucketDescriptor(_o: () => ResolvedCloudOptions): NodeDescriptor {
  const lowering: Lowering = ({ address, application, graph }) =>
    Effect.gen(function* () {
      const declared = yield* objectBucket({ address, app: graph.root.id, application });
      // No credentials on the entity: secret material must never reach an entity
      // (entities are rendered to a terminal).
      return {
        outputs: {
          url: declared.endpoint,
          bucket: declared.bucket,
          accessKeyId: declared.accessKeyId,
          secretAccessKey: declared.secretAccessKey,
        },
        entities: [{ kind: ENTITY_KINDS.bucket, id: declared.bucketId }],
      };
    });
  return Object.assign(lowering, { kind: 'resource' as const });
}
