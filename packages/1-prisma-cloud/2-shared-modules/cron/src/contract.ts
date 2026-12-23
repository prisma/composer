import { contract, rpc } from '@internal/service-rpc';
import { type } from 'arktype';

// ArkType accepts ISO forms that Date can't parse, such as 2026-W52-3.
const instant = type('string.date.iso').narrow(
  (value, ctx) =>
    !Number.isNaN(Date.parse(value)) || ctx.mustBe('a time such as 2026-12-23T08:00:00.000Z'),
);

export const triggerContract = contract({
  trigger: rpc({
    // A trigger sent by hand has no due time.
    input: type({ jobId: 'string', 'scheduledAt?': instant }),
    output: type({ ok: 'boolean' }),
  }),
});

export type TriggerContract = typeof triggerContract;
