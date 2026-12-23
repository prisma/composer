/** The check a caller of `deploy` can add before any service is assembled. Light enough for the operations double to run it as the deploy does. */
import { CliStructuredError } from '@internal/foundation/errors';
import { type ConvergeNextAction, nextActionsOf, withNextActions } from './next-action.ts';

/**
 * Why a `beforeAssemble` check refused the deploy: a structured error, such as the CLI engine's
 * `CliStructuredError`, or an `Error` given these fields. `nextActions` take the place of `fix`.
 * Any other field, and the error's `cause`, is dropped.
 */
export interface DeployRefusal extends Error {
  readonly code: `${string}.${string}`;
  readonly severity?: 'error' | 'warn' | 'info' | undefined;
  readonly why?: string | undefined;
  readonly fix?: string | undefined;
  readonly nextActions?: readonly ConvergeNextAction[] | undefined;
  readonly where?: { readonly path?: string; readonly line?: number } | undefined;
  readonly meta?: Record<string, unknown> | undefined;
  /** Where the code is documented. Without it, the run report links to the `prisma` CLI's error reference. */
  readonly docsUrl?: string | undefined;
}

/** Whether the deploy goes on. Composer's and the CLI engine's `Result` fit, and so does the plain object. */
export type BeforeAssembleResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: DeployRefusal };

export type BeforeAssemble = (app: {
  readonly name: string;
}) => BeforeAssembleResult | Promise<BeforeAssembleResult>;

function toComposerError(refusal: DeployRefusal): CliStructuredError {
  const { severity, why, fix, where, meta, docsUrl } = refusal;
  return withNextActions(
    new CliStructuredError(refusal.code, refusal.message, {
      ...(severity === undefined ? {} : { severity }),
      ...(why === undefined ? {} : { why }),
      ...(fix === undefined ? {} : { fix }),
      ...(where === undefined ? {} : { where }),
      ...(meta === undefined ? {} : { meta }),
      ...(docsUrl === undefined ? {} : { docsUrl }),
    }),
    nextActionsOf(refusal),
  );
}

/** Runs the check and returns its refusal, whether it returned or threw it. Anything else it throws is a defect and stays thrown. */
export async function refusalOf(
  check: BeforeAssemble | undefined,
  name: string,
): Promise<CliStructuredError | undefined> {
  try {
    const checked = await check?.({ name });
    return checked?.ok === false ? toComposerError(checked.failure) : undefined;
  } catch (error) {
    if (CliStructuredError.is(error)) return toComposerError(error);
    throw error;
  }
}
