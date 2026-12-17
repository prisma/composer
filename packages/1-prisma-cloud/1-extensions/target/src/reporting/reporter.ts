/**
 * This extension's deploy-run reporter: the session itself lives in
 * `@internal/lowering/builds`, which may read git and the deploy shell —
 * this package may do neither (invariants 4 and 5). All that is left here is
 * what the lowering side cannot know: how to read this extension's own
 * container, and which of its resources are not topology nodes.
 */
import type { ReporterDescriptor } from '@internal/core/config';
import * as Builds from '@internal/lowering/builds';
import { prismaCloudContainerOf } from '../container.ts';
import { writesTemplateVariables } from '../template-variables.ts';

export function prismaCloudReporter(): ReporterDescriptor {
  return Builds.buildReporter({
    refsOf: (container) => {
      const { projectId, branchId, defaultBranchId } = prismaCloudContainerOf(container);
      // The Build references only a non-production environment's Branch; the topology lives
      // on whichever Branch the deploy targets — the default one included.
      return { projectId, branchId, deployBranchId: branchId ?? defaultBranchId };
    },
    // A URL variable declares a template variable, which is not a topology node (ADR-0057), so a
    // template app sends the topology of the same app written in code.
    outsideTopology: writesTemplateVariables,
  });
}
