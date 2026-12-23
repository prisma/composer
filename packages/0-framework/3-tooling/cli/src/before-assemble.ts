/** The check a caller of `deploy` can add before any service is assembled. Light enough for the operations double to run it as the deploy does. */
import { CliStructuredError, isStructuredError } from '@internal/foundation/errors';
import { type ConvergeNextAction, nextActionsOf, withNextActions } from './next-action.ts';

/**
 * Why a `beforeAssemble` check refused the deploy: a structured error, such as the CLI engine's
 * `CliStructuredError`, or an `Error` given these fields. `nextActions` take the place of `fix`.
 * `meta` is kept as JSON data. Any other field, and the error's `cause`, is dropped.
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

/** `meta` as JSON data, so redaction reaches every text in it; `undefined` when it cannot be written as JSON. */
function plainData(meta: DeployRefusal['meta']): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(meta));
    return typeof parsed === 'object' && parsed !== null ? { ...parsed } : undefined;
  } catch {
    return undefined;
  }
}

function toComposerError(refusal: DeployRefusal): CliStructuredError {
  const { severity, why, fix, where, docsUrl } = refusal;
  const plainMeta = plainData(refusal.meta);
  return withNextActions(
    new CliStructuredError(refusal.code, refusal.message, {
      ...(severity === undefined ? {} : { severity }),
      ...(why === undefined ? {} : { why }),
      ...(fix === undefined ? {} : { fix }),
      ...(where === undefined ? {} : { where }),
      ...(plainMeta === undefined ? {} : { meta: plainMeta }),
      ...(docsUrl === undefined ? {} : { docsUrl }),
    }),
    nextActionsOf(refusal),
  );
}

function isRefusal(error: unknown): error is DeployRefusal {
  return CliStructuredError.is(error) || (error instanceof Error && isStructuredError(error));
}

/** The refusal in the check's answer, `undefined` for `ok: true`. Reads the answer as untrusted, since a plain JavaScript check may return anything. */
function refusalIn(answer: BeforeAssembleResult | undefined): DeployRefusal | undefined {
  if (answer?.ok === true) return undefined;
  if (answer?.ok === false && isRefusal(answer.failure)) return answer.failure;
  throw new TypeError(
    'The beforeAssemble check must return { ok: true }, or { ok: false, failure } where failure is an Error with a `code` such as ACME.WRONG_APP. It returned something else, so the deploy stopped.',
  );
}

async function answerOf(check: BeforeAssemble, name: string): Promise<BeforeAssembleResult> {
  try {
    return await check({ name });
  } catch (error) {
    if (isRefusal(error)) return { ok: false, failure: error };
    throw error;
  }
}

/** Runs the check and returns its refusal, whether it returned or threw it. Any other throw or answer is a defect, and is thrown. */
export async function refusalOf(
  check: BeforeAssemble | undefined,
  name: string,
): Promise<CliStructuredError | undefined> {
  if (check === undefined) return undefined;
  const refusal = refusalIn(await answerOf(check, name));
  return refusal === undefined ? undefined : toComposerError(refusal);
}
