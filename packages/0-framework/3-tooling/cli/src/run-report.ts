/**
 * The run report: one deploy's outcome as JSON, for tools that consume a
 * deploy rather than watch one — the Prisma GitHub Action reads it to build a
 * pull-request comment carrying preview links.
 *
 * Deliberately separate from `deployment-summary.ts`, the summary the
 * operation returns as a value. This one is written where the operator asked
 * for it, survives the run, is written on the failure path too, and carries a
 * version so a consumer can depend on its shape.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { StructuredError } from '@internal/foundation/errors';
import type { DeployedNodeSummary, DeploymentSummary } from './deployment-summary.ts';
import { type ErrorDiagnostic, toDiagnostic } from './diagnostic.ts';

/** Bump when a change would break a consumer that reads the current shape. */
export const RUN_REPORT_VERSION = 3;

/** Names the file to write the run report to, when `--report` is not passed. */
export const RUN_REPORT_FILE_ENV = 'PRISMA_COMPOSER_REPORT_FILE';

/** `app` is absent when the run failed before it knew what it deployed, and `failure` when it succeeded. */
export interface RunReport {
  readonly version: typeof RUN_REPORT_VERSION;
  readonly outcome: 'succeeded' | 'failed';
  readonly app?: { readonly name: string };
  readonly environment: string;
  readonly nodes: readonly DeployedNodeSummary[];
  /** The deploy's error in the CLI engine's diagnostic shape. A failed converge's reasons are in `meta.reasons`. */
  readonly failure?: ErrorDiagnostic;
}

export interface RunReportInput {
  readonly summary: DeploymentSummary | undefined;
  readonly environment: string;
  readonly failure: StructuredError | undefined;
}

export function toRunReport(input: RunReportInput): RunReport {
  return {
    version: RUN_REPORT_VERSION,
    outcome: input.failure === undefined ? 'succeeded' : 'failed',
    ...(input.summary === undefined ? {} : { app: { name: input.summary.app } }),
    environment: input.environment,
    nodes: input.summary?.nodes ?? [],
    ...(input.failure === undefined ? {} : { failure: toDiagnostic(input.failure) }),
  };
}

/**
 * The path to write to: the `--report` flag first, then the env var. Relative
 * paths resolve against the deploy's cwd. `undefined` means no report was
 * asked for, which is the common case and writes nothing.
 */
export function resolveRunReportPath(
  flag: string | undefined,
  env: string | undefined,
  cwd: string,
): string | undefined {
  const requested = flag !== undefined && flag.length > 0 ? flag : env;
  if (requested === undefined || requested.length === 0) return undefined;
  return path.resolve(cwd, requested);
}

/** Writes the report, creating the parent directory if needed. Returns why it could not be written, or undefined once it is. */
export function writeRunReport(filePath: string, report: RunReport): string | undefined {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
