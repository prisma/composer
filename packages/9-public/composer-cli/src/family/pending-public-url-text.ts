import type { RoutingUrlRecord } from '@internal/lowering/routing-url-details';

export interface PendingPublicUrl {
  readonly hostname: string;
  readonly firstUnmetCondition: string | null;
  readonly setupUrl: string | null;
}

/** What to do for a pending public URL. With `records`, one line per record to publish; without, one line saying to publish them. */
export function pendingPublicUrlLines(
  pending: PendingPublicUrl,
  records?: readonly RoutingUrlRecord[],
): string[] {
  const waitingOn =
    pending.firstUnmetCondition === null ? '' : `, waiting on ${pending.firstUnmetCondition}`;
  const check =
    pending.setupUrl === null
      ? 'press Check once on its page in the Prisma Console.'
      : `press Check once at ${pending.setupUrl}.`;
  const headline = `${pending.hostname} is pending${waitingOn}.`;
  if (records === undefined || records.length === 0) {
    return [headline, `Publish its DNS records, then ${check}`];
  }
  const typeWidth = Math.max(...records.map((record) => record.type.length));
  const nameWidth = Math.max(...records.map((record) => record.name.length));
  return [
    headline,
    'Publish these DNS records at your DNS host:',
    ...records.map(
      (record) =>
        `  ${record.type.padEnd(typeWidth)}  ${record.name.padEnd(nameWidth)}  ${record.value}`,
    ),
    `Then ${check}`,
  ];
}
