/**
 * The programmatic `deploy` operation (`@prisma/composer/control`): typed
 * input, structured result, no argv, no console, no process.exit. The
 * family's `deploy` command is a thin renderer over it. The executor
 * loads lazily, so importing this module executes nothing; an executor that
 * fails to load comes back as a structured failure, never a throw out of
 * the host.
 */
import type { PreflightFindings } from '@internal/core/config';
import { CliStructuredError } from '@internal/foundation/errors';
import { notOk, ok, type Result } from '@internal/foundation/result';
import type { BeforeAssemble } from '../before-assemble.ts';
import type { ComposerConfigSource } from '../composer-config.ts';
import type { DeploymentSummary } from '../deployment-summary.ts';
import { type ConvergeNextAction, nextActionsOf, withNextActions } from '../next-action.ts';
import { redactError, SecretRedaction } from '../redaction.ts';
import { RUN_REPORT_FILE_ENV, recordRunReport, resolveRunReportPath } from '../run-report.ts';
import { executorLoadFailure, type OperationDeps } from './shared.ts';
import type { StackStep, StepEvent } from './steps.ts';

/** A deploy step. `assemble-service` steps run inside `assemble`, one per service, and `apply-resource` steps inside `apply`, one per resource Alchemy touches. */
export type DeployStep = StackStep | { readonly name: 'preflight' };

export type DeployEvent =
  | StepEvent<DeployStep>
  /** Right after the preflight step, when it found platform variables with no value that no service needs. */
  | { readonly kind: 'preflight-findings'; readonly findings: PreflightFindings };

/** A failed deploy. `reportFailure` is `DEPLOY.REPORT_UNWRITABLE` when its run report could not be written either; like any field beyond the envelope's, `toEnvelope()` leaves it out. */
export class DeployFailure extends CliStructuredError {
  declare readonly reportFailure?: CliStructuredError;
  /** The next actions of the error a `beforeAssemble` check refused the deploy with, in place of `fix`. `toEnvelope()` leaves them out. */
  declare readonly nextActions?: readonly ConvergeNextAction[];

  /** The deploy's own failure, with the run report's when that could not be written either. */
  constructor(error: CliStructuredError, reportFailure?: CliStructuredError) {
    super(error.code, error.message, {
      severity: error.severity,
      ...(error.why === undefined ? {} : { why: error.why }),
      ...(error.fix === undefined ? {} : { fix: error.fix }),
      ...(error.where === undefined ? {} : { where: error.where }),
      ...(error.meta === undefined ? {} : { meta: error.meta }),
      ...(error.docsUrl === undefined ? {} : { docsUrl: error.docsUrl }),
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    });
    withNextActions(this, nextActionsOf(error));
    if (error.stack !== undefined) this.stack = error.stack;
    if (reportFailure !== undefined) this.reportFailure = reportFailure;
  }
}

/** The environment `deploy` targets when none is named. */
export const DEFAULT_DEPLOY_ENVIRONMENT = 'production';

export interface DeployInput {
  /**
   * Composer's configuration: the `deploy` section of `prisma.config.ts` and that file. The operation does not look for a config file; it refuses a section the CLI would refuse, before any work starts. When the section holds `app`, the root is read from a native import of `file`, and a root whose name differs from `value.app`'s is refused with `CONFIG.APP_MISMATCH`.
   */
  readonly config: ComposerConfigSource;
  /** The entry module, resolved against `cwd`. Overrides the `app` or `entry` in `config`; without any of them the operation fails with `CONFIG.ENTRY_MISSING`. */
  readonly entry?: string | undefined;
  /** Override the root node's name (the `--name` flag's slot). */
  readonly name?: string | undefined;
  /** The environment to deploy to. Defaults to `production`. */
  readonly environment?: string | undefined;
  /** Defaults to process.cwd(); the directory `.prisma-composer/` and `.alchemy` state live under. */
  readonly cwd?: string | undefined;
  /**
   * Where to write the run report — the deploy's outcome as JSON, for a tool
   * that consumes a deploy rather than watches one. Relative paths resolve
   * against `cwd`. Absent falls back to `PRISMA_COMPOSER_REPORT_FILE`, and
   * absent from both writes no report. A report that cannot be written is
   * `DEPLOY.REPORT_UNWRITABLE`: the success's `reportFailure`, or beside a
   * failure as its `reportFailure`.
   */
  readonly reportPath?: string | undefined;
  /**
   * An existing report record this deploy belongs to — the `--build-id` flag's
   * slot. A CI job that opens the record before invoking Composer passes the
   * id here, and the target's reporter joins that record instead of creating
   * one. Absent falls back to whatever the target reads from environment variables.
   */
  readonly reportId?: string | undefined;
  /**
   * Called once with the app's resolved name, after the app is loaded and checked, and before any
   * service is assembled or anything is created on a platform. The deploy fails with the error
   * it returns, which the run report records. An error with a dotted upper-case `code` that
   * it throws counts as returned; any other throw, or any other answer, rejects the deploy.
   */
  readonly beforeAssemble?: BeforeAssemble | undefined;
  /** Each step as it starts and finishes, in real time. Rendering is the host's. */
  readonly onEvent?: ((event: DeployEvent) => void) | undefined;
  /** Interrupts the plan or apply when it aborts. The deploy then fails with `DEPLOY.INTERRUPTED`, after releasing the environment's state lease. */
  readonly signal?: AbortSignal | undefined;
}

export interface DeploySuccess {
  /** What the apply deployed. */
  readonly summary: DeploymentSummary;
  /** How long the whole deploy took, from the call to its result. */
  readonly durationMs: number;
  /** `DEPLOY.REPORT_UNWRITABLE`, when the deploy succeeded but its run report could not be written. */
  readonly reportFailure?: CliStructuredError;
}

export async function deploy(input: DeployInput): Promise<Result<DeploySuccess, DeployFailure>> {
  return deployWithDeps(input, {});
}

/** In-package variant threading the injection seam, which the family's
 * commands and the unit tests use. Deliberately NOT re-exported through `./control` — the seam mirrors
 * internal types and is not part of the published surface. */
export async function deployWithDeps(
  input: DeployInput,
  deps: OperationDeps,
): Promise<Result<DeploySuccess, DeployFailure>> {
  const startedAt = performance.now();
  const cwd = input.cwd ?? process.cwd();
  let executor: typeof import('./execute-deploy-destroy.ts');
  try {
    executor = await import('./execute-deploy-destroy.ts');
  } catch (error) {
    const failure = executorLoadFailure('deploy', error);
    const redaction = deps.redaction ?? new SecretRedaction(process.env);
    const unwritable = reportFailureBeforeThePipeline(
      input,
      cwd,
      redactError(failure, redaction),
      (text) => redaction.redact(text),
    );
    return notOk(unwritable === undefined ? failure : new DeployFailure(failure, unwritable));
  }
  const result = await executor.executeDeploy(input, deps, cwd);
  if (!result.ok) return result;
  return ok({ ...result.value, durationMs: Math.round(performance.now() - startedAt) });
}

/** The executor never ran, so the run report it would have written is written here. Returns why it could not be. */
function reportFailureBeforeThePipeline(
  input: DeployInput,
  cwd: string,
  failure: CliStructuredError,
  redact: (text: string) => string,
): CliStructuredError | undefined {
  const reportPath = resolveRunReportPath(input.reportPath, process.env[RUN_REPORT_FILE_ENV], cwd);
  if (reportPath === undefined) return undefined;
  return recordRunReport(
    reportPath,
    { summary: undefined, environment: input.environment ?? DEFAULT_DEPLOY_ENVIRONMENT, failure },
    redact,
  );
}
