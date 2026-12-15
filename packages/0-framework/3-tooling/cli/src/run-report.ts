/** The run report: the file `prisma deploy --report` writes, one deploy's outcome as JSON for a tool that reads a deploy rather than watching it. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CliStructuredError, type StructuredError } from '@internal/foundation/errors';
import type { DeployedNodeSummary, DeploymentSummary } from './deployment-summary.ts';
import { type Diagnostic, toDiagnostic } from './diagnostic.ts';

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
  /** The deploy's error in the CLI engine's diagnostic shape, always with its docs link. A failed converge's reasons are in `meta.reasons`. */
  readonly failure?: Diagnostic & { readonly docsUrl: string };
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

/** Writes the report, and returns `DEPLOY.REPORT_UNWRITABLE` when it could not be written. */
export function recordRunReport(
  filePath: string,
  input: RunReportInput,
  redact: (text: string) => string,
): CliStructuredError | undefined {
  const detail = writeRunReport(filePath, toRunReport(input));
  if (detail === undefined) return undefined;
  return new CliStructuredError(
    'DEPLOY.REPORT_UNWRITABLE',
    `Could not write the run report to ${filePath}: ${redact(detail)}`,
    {
      why:
        input.failure === undefined
          ? 'The deploy finished, but a tool waiting for the run report would not find it.'
          : 'A tool waiting for the run report would not find it.',
      fix: 'Make the report path writable, or name another one with --report or PRISMA_COMPOSER_REPORT_FILE, then deploy again.',
      meta: { path: filePath },
    },
  );
}
