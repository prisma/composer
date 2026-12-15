import type { RoutingUrlRecord } from '@internal/lowering/routing-url-details';

export interface PendingPublicUrl {
  readonly hostname: string;
  readonly firstUnmetCondition: string | null;
  readonly setupUrl: string | null;
  readonly records: readonly RoutingUrlRecord[];
}

/**
 * What to do for a pending public URL: publish its records and press Check, or, with none to
 * publish, what it waits on and where to look. `lines` lays the records out one per line; `sentence`
 * keeps everything to sentences, for a table cell.
 */
export function pendingPublicUrlLines(
  pending: PendingPublicUrl,
  layout: 'lines' | 'sentence',
): string[] {
  const waitingOn =
    pending.firstUnmetCondition === null ? '' : `, waiting on ${pending.firstUnmetCondition}`;
  const headline = `${pending.hostname} is pending${waitingOn}.`;
  const { records, setupUrl } = pending;
  if (records.length === 0) {
    return [
      headline,
      setupUrl === null
        ? 'See its page in the Prisma Console for what to do.'
        : `See its page for what to do: ${setupUrl}.`,
    ];
  }
  const check =
    setupUrl === null
      ? 'press Check once on its page in the Prisma Console.'
      : `press Check once at ${setupUrl}.`;
  if (layout === 'sentence') {
    const list = records.map((record) => `${record.type} ${record.name} = ${record.value}`);
    return [headline, `Publish ${list.join(' and ')}, then ${check}`];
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
