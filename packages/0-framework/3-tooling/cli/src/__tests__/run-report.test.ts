import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
  test('a successful run carries the format version 2, the app, its nodes, and no failure', () => {
    const report = toRunReport({ summary, environment: 'preview', failure: undefined });

    expect(report).toEqual({
      version: 2,
      outcome: 'succeeded',
      app: 'storefront',
      environment: 'preview',
      nodes: summary.nodes,
      failure: null,
    });
  });

  test('a failed run before any summary still names its cause', () => {
    const report = toRunReport({
      summary: undefined,
      environment: 'production',
      failure: {
        code: 'DEPLOY.PREFLIGHT_FAILED',
        message: 'STRIPE_KEY is not set for preview.',
        reasons: [],
      },
    });

    expect(report.outcome).toBe('failed');
    expect(report.failure).toEqual({
      code: 'DEPLOY.PREFLIGHT_FAILED',
      message: 'STRIPE_KEY is not set for preview.',
      reasons: [],
    });
  });

  test('absent scalars are null rather than missing, so a consumer can read them unguarded', () => {
    const report = toRunReport({
      summary: undefined,
      environment: 'production',
      failure: undefined,
    });

    expect(Object.keys(report).sort()).toEqual([
      'app',
      'environment',
      'failure',
      'nodes',
      'outcome',
      'version',
    ]);
    expect(report.app).toBeNull();
    expect(report.environment).toBe('production');
    expect(report.nodes).toEqual([]);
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

    expect(writeRunReport(target, report)).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual(report);
  });

  test('a path that cannot be written reports the failure instead of throwing', () => {
    const dir = tempDir();
    // The parent is a file, so no directory can be created under it.
    fs.writeFileSync(path.join(dir, 'blocked'), '');

    expect(
      writeRunReport(
        path.join(dir, 'blocked', 'run.json'),
        toRunReport({ summary, environment: 'production', failure: undefined }),
      ),
    ).toBe(false);
  });
});
