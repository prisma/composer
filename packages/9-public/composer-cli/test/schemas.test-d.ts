/**
 * Each arktype type behind a published JSON Schema equals the TypeScript type
 * the command returns, so the two cannot drift. The schemas are wider in one
 * way, and the comparison says so: an open set is any string.
 */

import type { ConvergeNextAction, Diagnostic, RunReport } from '@internal/cli/control';
import type { DeployResult, DevResult, DevStopResult, DevUrlResult } from '@internal/cli/family';
import type { DeployListResult } from '../src/family/deploy-list.ts';
import type { EmulatorListResult } from '../src/family/emulator-list.ts';
import type {
  deployListResultType,
  deployResultType,
  devResultType,
  devStopResultType,
  devUrlResultType,
  diagnosticType,
  emulatorListResultType,
  runReportType,
} from '../src/schemas.ts';

type Plain<T> = T extends readonly (infer U)[]
  ? Plain<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Plain<T[K]> }
    : T;

type Equal<A, B> = [Plain<A>] extends [Plain<B>]
  ? [Plain<B>] extends [Plain<A>]
    ? true
    : false
  : false;

type OpenKind<T> = Omit<T, 'kind'> & { readonly kind: string };

type WireEmulatorList = {
  readonly emulators: readonly (Omit<
    OpenKind<EmulatorListResult['emulators'][number]>,
    'instances'
  > & {
    readonly instances?: readonly OpenKind<
      NonNullable<EmulatorListResult['emulators'][number]['instances']>[number]
    >[];
  })[];
};

type WireNextAction = OpenKind<ConvergeNextAction>;
type WireDiagnostic = Omit<Diagnostic, 'code' | 'nextActions' | 'docsUrl'> & {
  readonly code: string;
  readonly nextActions: readonly WireNextAction[];
  readonly docsUrl: string;
};
type WireReport = Omit<RunReport, 'failure'> & { readonly failure?: WireDiagnostic };

export const deployMatches: Equal<typeof deployResultType.infer, DeployResult> = true;
export const deployListMatches: Equal<typeof deployListResultType.infer, DeployListResult> = true;
export const devMatches: Equal<typeof devResultType.infer, DevResult> = true;
export const devUrlMatches: Equal<typeof devUrlResultType.infer, DevUrlResult> = true;
export const devStopMatches: Equal<typeof devStopResultType.infer, DevStopResult> = true;
export const emulatorListMatches: Equal<typeof emulatorListResultType.infer, WireEmulatorList> =
  true;
export const runReportMatches: Equal<typeof runReportType.infer, WireReport> = true;
export const diagnosticMatches: Equal<typeof diagnosticType.infer, WireDiagnostic> = true;

// The comparison is not vacuous: a field missing on either side fails.
export const missingFieldFails: Equal<
  typeof deployResultType.infer,
  Omit<DeployResult, 'durationMs'>
> = false;
