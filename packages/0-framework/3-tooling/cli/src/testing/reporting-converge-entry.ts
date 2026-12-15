import type { DeploymentResult } from '@internal/core/deploy';
import type { AppConvergeEntry } from '../app-converge.ts';

/**
 * Runs the deployment report after a stand-in converge applies, as Alchemy's
 * apply does, with an app that deployed nothing. A converge that ran the
 * report itself keeps its own result.
 */
export function reportingConvergeEntry(entry: AppConvergeEntry): AppConvergeEntry {
  let report: ((result: DeploymentResult) => void) | undefined;
  let app = '';
  let reported = false;
  return {
    ...entry,
    lower: (root, config, options) => {
      const requested = options.report;
      app = options.name;
      reported = false;
      report =
        requested === undefined
          ? undefined
          : (result) => {
              reported = true;
              requested(result);
            };
      return entry.lower(root, config, report === undefined ? options : { ...options, report });
    },
    converge: async (request) => {
      const outcome = await entry.converge(request);
      if (outcome.kind === 'applied' && !reported) {
        report?.({ app, nodes: [], findings: { unset: [] } });
      }
      return outcome;
    },
  };
}
