import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliStructuredError } from '@internal/foundation/errors';
import type { DeploymentSummary } from '../deployment-summary.ts';
import { resolveRunReportPath, toRunReport, writeRunReport } from '../run-report.ts';

const summary = {
  app: 'storefront',
  nodes: [
    {
      address: 'storefront.web',
      entities: [{ kind: 'compute-service', id: 'app_1', url: 'https://web.example' }],
    },
  ],
  findings: { unset: [] },
} satisfies DeploymentSummary;

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-report-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('toRunReport', () => {
  test('a successful run carries the format version 3, the app, its nodes, and no failure', () => {
    const report = toRunReport({ summary, environment: 'preview', failure: undefined });

    expect(report).toEqual({
      version: 3,
      outcome: 'succeeded',
      app: { name: 'storefront' },
      environment: 'preview',
      nodes: summary.nodes,
    });
  });

  test("a failed run before any summary has no app, and its failure in the engine's diagnostic shape", () => {
    const report = toRunReport({
      summary: undefined,
      environment: 'production',
      failure: new CliStructuredError(
        'DEPLOY.PREFLIGHT_FAILED',
        'STRIPE_KEY is not set for preview.',
        {
          why: 'Every service that reads it needs a value.',
          fix: 'Set STRIPE_KEY, then deploy again.',
          where: { path: 'prisma.config.ts' },
        },
      ),
    });

    expect(report).toEqual({
      version: 3,
      outcome: 'failed',
      environment: 'production',
      nodes: [],
      failure: {
        code: 'DEPLOY.PREFLIGHT_FAILED',
        severity: 'error',
        summary: 'STRIPE_KEY is not set for preview.',
        why: 'Every service that reads it needs a value.',
        nextActions: [{ kind: 'user-choice', label: 'Set STRIPE_KEY, then deploy again.' }],
        where: { path: 'prisma.config.ts' },
        docsUrl: 'https://www.prisma.io/docs/cli/error-reference/DEPLOY.PREFLIGHT_FAILED',
      },
    });
  });

  test("a failed converge's reasons are in the failure's meta, and an error's own docs link wins", () => {
    const reasons = [{ tag: 'ProviderError', message: 'the provider refused' }];
    const report = toRunReport({
      summary: undefined,
      environment: 'production',
      failure: new CliStructuredError('DEPLOY.ENGINE_FAILED', 'Alchemy could not deploy the app.', {
        meta: { reasons },
        docsUrl: 'https://example.invalid/engine-failed',
      }),
    });

    expect(report.failure).toMatchObject({
      meta: { reasons },
      nextActions: [],
      docsUrl: 'https://example.invalid/engine-failed',
    });
  });
});

describe('resolveRunReportPath', () => {
  const cwd = path.resolve(path.sep, 'work');

  test('the flag wins over the environment variable', () => {
    expect(resolveRunReportPath('flag.json', 'env.json', cwd)).toBe(path.join(cwd, 'flag.json'));
  });

  test('the environment variable applies when no flag was passed', () => {
    expect(resolveRunReportPath(undefined, 'env.json', cwd)).toBe(path.join(cwd, 'env.json'));
  });

  test('an absolute path is left alone', () => {
    const absolute = path.resolve(path.sep, 'elsewhere', 'out.json');
    expect(resolveRunReportPath(absolute, undefined, cwd)).toBe(absolute);
  });

  test('neither asked for means no report is written', () => {
    expect(resolveRunReportPath(undefined, undefined, cwd)).toBeUndefined();
    expect(resolveRunReportPath('', '', cwd)).toBeUndefined();
  });
});

describe('writeRunReport', () => {
  test('writes parseable JSON, creating the parent directory', () => {
    const target = path.join(tempDir(), 'nested', 'run.json');
    const report = toRunReport({ summary, environment: 'production', failure: undefined });

    expect(writeRunReport(target, report)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual(report);
  });

  test('a path that cannot be written returns why instead of throwing', () => {
    const dir = tempDir();
    // The parent is a file, so no directory can be created under it.
    fs.writeFileSync(path.join(dir, 'blocked'), '');

    expect(
      writeRunReport(
        path.join(dir, 'blocked', 'run.json'),
        toRunReport({ summary, environment: 'production', failure: undefined }),
      ),
    ).toEqual(expect.any(String));
  });
});
