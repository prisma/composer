import type { DeployedEntity } from '@internal/core/deploy';
import type { paths } from '@prisma/management-api-sdk';
import { ENTITY_KINDS } from './entity-kinds.ts';

type BranchRoutingUrl =
  paths['/v1/projects/{projectId}/branches/{branchId}/urls']['get']['responses'][200]['content']['application/json']['data'][number];

export type RoutingUrlStatus = BranchRoutingUrl['status'];
export type RoutingUrlCondition = BranchRoutingUrl['firstUnmetCondition'];

/** A DNS record a hostname still needs published. */
export interface RoutingUrlRecord {
  readonly type: string;
  readonly name: string;
  readonly value: string;
}

/** What a deploy reports about a RoutingUrl, carried in its public URL entity's `details`. */
export interface RoutingUrlReport {
  readonly hostname: string;
  readonly status: RoutingUrlStatus;
  readonly firstUnmetCondition: string | null;
  readonly setupUrl: string | null;
  readonly records: readonly RoutingUrlRecord[];
}

const RECORD_KEY = /^(\S+) (\S+)$/;

/** `details` for a RoutingUrl: its fields, and one `<TYPE> <name>` entry per record, whose value is the record's value. */
export function routingUrlDetails(report: RoutingUrlReport): Record<string, string> {
  const details: Record<string, string> = { hostname: report.hostname, status: report.status };
  if (report.firstUnmetCondition !== null) {
    details['firstUnmetCondition'] = report.firstUnmetCondition;
  }
  if (report.setupUrl !== null) details['setupUrl'] = report.setupUrl;
  for (const record of report.records) details[`${record.type} ${record.name}`] = record.value;
  return details;
}

/** The report {@link routingUrlDetails} wrote, or undefined when `details` is not one. */
export function routingUrlReportOf(
  details: Readonly<Record<string, string>>,
): RoutingUrlReport | undefined {
  const { hostname, status, firstUnmetCondition, setupUrl, ...rest } = details;
  if (hostname === undefined || (status !== 'pending' && status !== 'active')) return undefined;
  const records = Object.entries(rest).flatMap(([key, value]) => {
    const match = RECORD_KEY.exec(key);
    return match?.[1] === undefined || match[2] === undefined
      ? []
      : [{ type: match[1], name: match[2], value }];
  });
  return {
    hostname,
    status,
    firstUnmetCondition: firstUnmetCondition ?? null,
    setupUrl: setupUrl ?? null,
    records,
  };
}

/** A RoutingUrl as a public URL entity: reachable at `url` only once active, otherwise with what is still to do in `details`. */
export function routingUrlEntity(url: RoutingUrlReport & { readonly id: string }): DeployedEntity {
  return {
    kind: ENTITY_KINDS.publicUrl,
    id: url.id,
    ...(url.status === 'active' ? { url: `https://${url.hostname}` } : {}),
    details: routingUrlDetails(url),
  };
}
