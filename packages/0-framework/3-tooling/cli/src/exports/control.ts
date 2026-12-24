/**
 * Public surface (the `./control` subpath): the programmatic
 * deploy/destroy/dev/devUrl/devStop/log operations. Implementation lives in ../operations/.
 * Importing it executes nothing — the heavy pipeline loads lazily inside
 * each operation. Distinct from an EXTENSION's `/control`
 * entry (ADR-0017's control-plane descriptors, importable only from
 * `prisma.config.ts`): this subpath is for hosts driving the deploy
 * pipeline in-process. Each operation takes the `deploy` section of
 * `prisma.config.ts` and that file's path as its `config` input.
 *
 * Failures are `CliStructuredError`s on the shared `Result` shape. The
 * class itself is deliberately not value-exported: hosts recognize failures
 * structurally, via their own foundation copy's predicates (ADR-0044's
 * structural recognition; ADR 239 in prisma/prisma).
 */

export type {
  PlatformVariableReader,
  PreflightFindings,
  UnsetPlatformVariable,
} from '@internal/core/config';
export type { CliStructuredError } from '@internal/foundation/errors';
export type { NotOk, Ok, Result } from '@internal/foundation/result';
export type { ComposerConfigSource } from '../composer-config.ts';
export type { ConvergeFailureReason, ConvergeNextAction } from '../converge-in-process.ts';
export type { ChangedSetting, DataLossCause } from '../data-loss.ts';
export type { DeployedNodeSummary, DeploymentSummary } from '../deployment-summary.ts';
export type { Diagnostic } from '../diagnostic.ts';
export type {
  DeployEvent,
  DeployFailure,
  DeployInput,
  DeployStep,
  DeploySuccess,
} from '../operations/deploy.ts';
export { deploy } from '../operations/deploy.ts';
export type {
  AnswerDeployQuestions,
  DeployAnswer,
  DeployQuestion,
  DeployQuestionVerb,
} from '../operations/deploy-questions.ts';
export type {
  DestroyEvent,
  DestroyInput,
  DestroyStep,
  NoLocalDeployStateEvent,
} from '../operations/destroy.ts';
export { destroy } from '../operations/destroy.ts';
export type { DevEvent, DevInput, DevSession } from '../operations/dev.ts';
export { dev } from '../operations/dev.ts';
export type { DevStopInput, DevStopped, DevUrl, DevUrlInput } from '../operations/dev-current.ts';
export { devStop, devUrl } from '../operations/dev-current.ts';
export type { LogAttached, LogEvent, LogInput, LogLine } from '../operations/log.ts';
export { log } from '../operations/log.ts';
export type { ServiceEndpoint } from '../operations/shared.ts';
export type { RunReport } from '../run-report.ts';
export { RUN_REPORT_FILE_ENV, RUN_REPORT_VERSION } from '../run-report.ts';
