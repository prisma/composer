import { describe, expect, test } from 'bun:test';
import { CliStructuredError } from '@internal/foundation/errors';
import { DeployFailure } from '../deploy.ts';

describe('DeployFailure', () => {
  test('keeps every field and the stack of the deploy error it carries', () => {
    const error = new CliStructuredError('DEPLOY.FAILED', 'the deploy failed', {
      severity: 'error',
      why: 'why',
      fix: 'fix',
      where: { path: 'prisma.config.ts', line: 3 },
      meta: { node: 'api' },
      docsUrl: 'https://example.com/docs',
      cause: new Error('root cause'),
    });
    const reportFailure = new CliStructuredError('DEPLOY.REPORT_UNWRITABLE', 'cannot write');

    const failure = new DeployFailure(error, reportFailure);

    const { reportFailure: carried, ...rest } = { ...failure };
    expect(rest).toEqual({ ...error });
    expect(carried).toBe(reportFailure);
    expect(failure.message).toBe(error.message);
    expect(failure.cause).toBe(error.cause);
    expect(failure.stack).toBe(error.stack);
  });
});
