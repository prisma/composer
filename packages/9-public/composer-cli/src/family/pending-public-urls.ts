/**
 * After a deploy, what a person must do for each public URL whose hostname
 * is not serving yet. The Prisma Cloud target puts the hostname's status, its
 * first unmet condition, its setup page and its records to publish in the
 * public URL entity's details. Only those entities are read: other entities'
 * details, such as a compute service's input document, are never printed.
 */

import type { ComposerOperations } from '@internal/cli/family';

type Deploy = ComposerOperations['deploy'];
type DeploySummary = NonNullable<
  Extract<Awaited<ReturnType<Deploy>>, { ok: true }>['value']['summary']
>;
type Entity = DeploySummary['nodes'][number]['entities'][number];

const RECORD_KEY = /^(TXT|CNAME) (\S+)$/;

function pendingText(address: string, details: Readonly<Record<string, string>>): string {
  const hostname = details['hostname'] ?? address;
  const waitingOn =
    details['firstUnmetCondition'] === undefined
      ? ''
      : `, waiting on ${details['firstUnmetCondition']}`;
  const records = Object.entries(details).flatMap(([key, value]) => {
    const match = RECORD_KEY.exec(key);
    return match === null ? [] : [{ type: match[1] ?? '', name: match[2] ?? '', value }];
  });
  const typeWidth = Math.max(0, ...records.map((record) => record.type.length));
  const nameWidth = Math.max(0, ...records.map((record) => record.name.length));
  const lines = [`${address}: ${hostname} is pending${waitingOn}.`];
  if (records.length > 0) {
    lines.push('  Publish these DNS records at your DNS host:');
    for (const record of records) {
      lines.push(
        `    ${record.type.padEnd(typeWidth)}  ${record.name.padEnd(nameWidth)}  ${record.value}`,
      );
    }
  }
  const setupUrl = details['setupUrl'];
  lines.push(
    setupUrl === undefined
      ? '  Then press Check once on its page in the Prisma Console.'
      : `  Then press Check once at ${setupUrl}.`,
  );
  return lines.join('\n');
}

const isPendingPublicUrl = (
  entity: Entity,
): entity is Entity & { readonly details: Readonly<Record<string, string>> } =>
  entity.kind === 'public-url' && entity.details?.['status'] === 'pending';

/** One block per pending public URL in the summary, or none. */
export function pendingPublicUrlTexts(summary: DeploySummary): readonly string[] {
  return summary.nodes.flatMap((node) =>
    node.entities
      .filter(isPendingPublicUrl)
      .map((entity) => pendingText(node.address, entity.details)),
  );
}

/** `deploy`, followed by a warning for each public URL whose hostname is not serving yet. */
export function withPendingPublicUrls(deploy: Deploy): Deploy {
  return async (input, deps) => {
    const result = await deploy(input, deps);
    if (result.ok && result.value.summary !== undefined) {
      for (const text of pendingPublicUrlTexts(result.value.summary)) {
        input.onEvent?.({ kind: 'message', severity: 'warn', text });
      }
    }
    return result;
  };
}
