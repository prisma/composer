/** Public surface: the shared CLI error foundation (duplicated from prisma/prisma pending extraction). Implementation lives in `../structured-error.ts`, `../internal-error.ts`, and `../cli-structured-error.ts`. */
export type {
  CliErrorConflict,
  CliErrorEnvelope,
} from '../cli-structured-error.ts';
export { CliStructuredError } from '../cli-structured-error.ts';
export { describeKind } from '../describe-kind.ts';
export { assertNever, InternalError, isInternalError } from '../internal-error.ts';
export { quotedList } from '../quoted-list.ts';
export type { SchemaIssue } from '../schema-issues.ts';
export { issuePath, issuesText } from '../schema-issues.ts';
export type { StructuredError, StructuredErrorOptions } from '../structured-error.ts';
export {
  DOCS_BASE,
  docsUrlFor,
  isStructuredError,
  structuredError,
} from '../structured-error.ts';
