/**
 * The one call edge between the scheduler and the app's runner: `trigger`.
 * The scheduler depends on it (`rpc(triggerContract)`); the runner exposes it
 * (`expose: { trigger: triggerContract }`). `jobId` travels as data through this
 * single method — adding a job never adds a method, service, or port.
 * `scheduledAt` is the slot the run is for. It is absent when a person triggers
 * a job by hand, and from a scheduler deployed before the field existed.
 */
import { contract, rpc } from '@internal/service-rpc';
import { type } from 'arktype';

export const triggerContract = contract({
  trigger: rpc({
    input: type({ jobId: 'string', 'scheduledAt?': 'string.date.iso' }),
    output: type({ ok: 'boolean' }),
  }),
});

export type TriggerContract = typeof triggerContract;
