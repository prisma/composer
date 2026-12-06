import type { NodeDescriptor } from '@internal/core/config';
import type { Lowering } from '@internal/core/deploy';
import * as Effect from 'effect/Effect';
import { projectRows } from './project-rows.ts';
import type { ResolvedCloudOptions } from './shared.ts';

/** A template variable's rows are project rows, declared with the others by the first node that asks. */
export function templateVariablesDescriptor(o: () => ResolvedCloudOptions): NodeDescriptor {
  const lowering: Lowering = (ctx) =>
    projectRows(ctx, o().region).pipe(Effect.as({ outputs: {}, entities: [] }));
  return Object.assign(lowering, { kind: 'resource' as const });
}
