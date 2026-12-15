/** After a deploy, a warning for each public URL whose hostname is not serving yet. Only public URL entities are read. */

import type { ComposerOperations } from '@internal/cli/family';
import { routingUrlReportOf } from '@internal/lowering/routing-url-details';
import { pendingPublicUrlLines } from './pending-public-url-text.ts';

type Deploy = ComposerOperations['deploy'];
type DeploySummary = NonNullable<
  Extract<Awaited<ReturnType<Deploy>>, { ok: true }>['value']['summary']
>;

const AS_OF_THIS_DEPLOY =
  'This is as of the last change this deploy made to it; that page shows the current state.';

/** One block per pending public URL in the summary, or none. */
export function pendingPublicUrlTexts(summary: DeploySummary): readonly string[] {
  return summary.nodes.flatMap((node) =>
    node.entities.flatMap((entity) => {
      if (entity.kind !== 'public-url' || entity.details === undefined) return [];
      const report = routingUrlReportOf(entity.details);
      if (report?.status !== 'pending') return [];
      const [headline, ...rest] = pendingPublicUrlLines(report, report.records);
      return [
        [
          `${node.address}: ${headline}`,
          ...[...rest, AS_OF_THIS_DEPLOY].map((line) => `  ${line}`),
        ].join('\n'),
      ];
    }),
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
