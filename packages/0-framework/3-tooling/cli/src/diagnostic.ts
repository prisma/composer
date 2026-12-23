/** A failure in the CLI engine's diagnostic shape, built without the engine, so the operations can write it into the run report. */
import type { StructuredError } from '@internal/foundation/errors';
import { type ConvergeNextAction, nextActionsOf } from './next-action.ts';

/** The `prisma` CLI's error reference, where every Composer code is documented. */
export const CLI_ERROR_REFERENCE = 'https://www.prisma.io/docs/cli/error-reference/';

/**
 * A diagnostic as data, in the shape of the CLI engine's `Diagnostic` (`@prisma/cli-engine/protocol`).
 * Declared here so the published types name no engine package; `diagnostic.test-d.ts` keeps it
 * identical to the engine's.
 */
export interface Diagnostic {
  readonly code: `${string}.${string}`;
  readonly severity: 'error' | 'warn' | 'info';
  readonly summary: string;
  readonly why?: string;
  readonly nextActions: readonly ConvergeNextAction[];
  readonly where?: { readonly path?: string; readonly line?: number };
  readonly meta?: Record<string, unknown>;
  readonly docsUrl?: string;
}

/** Composer's `fix` is prose with no command inside it, so it is one `user-choice` action. */
export function fixAsNextActions(fix: string | undefined): readonly ConvergeNextAction[] {
  return fix === undefined ? [] : [{ kind: 'user-choice', label: fix }];
}

/** What to do about `error`: the next actions it carries, else its `fix` as one. */
export function remedyOf(error: StructuredError): readonly ConvergeNextAction[] {
  const nextActions = nextActionsOf(error);
  return nextActions.length > 0 ? nextActions : fixAsNextActions(error.fix);
}

/** The failure as the engine prints it, with the docs link the engine gives its code. */
export function toDiagnostic(error: StructuredError): Diagnostic & { readonly docsUrl: string } {
  return {
    code: error.code,
    severity: error.severity ?? 'error',
    summary: error.message,
    ...(error.why === undefined ? {} : { why: error.why }),
    nextActions: remedyOf(error),
    ...(error.where === undefined ? {} : { where: error.where }),
    ...(error.meta === undefined ? {} : { meta: error.meta }),
    docsUrl: error.docsUrl ?? `${CLI_ERROR_REFERENCE}${error.code}`,
  };
}
