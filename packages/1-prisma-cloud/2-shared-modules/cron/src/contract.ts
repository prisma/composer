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

// ArkType accepts ISO forms that Date can't parse, such as 2026-W52-3.
const instant = type('string.date.iso').narrow(
  (value, ctx) =>
    !Number.isNaN(Date.parse(value)) || ctx.mustBe('a time such as 2026-12-23T08:00:00.000Z'),
);

export const triggerContract = contract({
  trigger: rpc({
    input: type({ jobId: 'string', 'scheduledAt?': instant }),
    output: type({ ok: 'boolean' }),
  }),
});

export type TriggerContract = typeof triggerContract;
