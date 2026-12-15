/**
 * A Composer failure in the CLI engine's diagnostic shape, as data. The deploy
 * report carries it, and the command family hands the same fields to the
 * engine, so a failure reads the same in a report as in an envelope. Nothing
 * here imports the engine: the operations write the report without it.
 */
import type { StructuredError } from '@internal/foundation/errors';

/** The `prisma` CLI's error reference. The engine appends `<CODE>` to it for every diagnostic that has no docs link of its own. */
export const CLI_ERROR_REFERENCE = 'https://www.prisma.io/docs/cli/error-reference/';

/** The engine's `user-choice` next action: the prose fix, as one action. */
export interface FixAction {
  readonly kind: 'user-choice';
  readonly label: string;
}

export interface ErrorDiagnostic {
  readonly code: StructuredError['code'];
  readonly severity: 'error' | 'warn' | 'info';
  readonly summary: string;
  readonly why?: string;
  readonly nextActions: readonly FixAction[];
  readonly where?: { readonly path?: string; readonly line?: number };
  readonly meta?: Record<string, unknown>;
  readonly docsUrl: string;
}

/**
 * Composer's `fix` is prose with no command inside it, so it carries over as
 * one `user-choice` action, the engine's own kind for such a fix.
 */
export function fixAsNextActions(fix: string | undefined): readonly FixAction[] {
  return fix === undefined ? [] : [{ kind: 'user-choice', label: fix }];
}

/** The failure as the engine would print it, with the docs link the engine would give its code. */
export function toDiagnostic(error: StructuredError): ErrorDiagnostic {
  return {
    code: error.code,
    severity: error.severity ?? 'error',
    summary: error.message,
    ...(error.why === undefined ? {} : { why: error.why }),
    nextActions: fixAsNextActions(error.fix),
    ...(error.where === undefined ? {} : { where: error.where }),
    ...(error.meta === undefined ? {} : { meta: error.meta }),
    docsUrl: error.docsUrl ?? `${CLI_ERROR_REFERENCE}${error.code}`,
  };
}
