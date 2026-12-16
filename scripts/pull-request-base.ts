// The base branch's root package.json in a pull request, fetched as check-release-notes.ts always has: only the base's tip, and never making a full clone shallow.
import { execFileSync } from 'node:child_process';

export function basePackageJson(rootDir: string, baseRef: string): string {
  const isShallow =
    execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
      cwd: rootDir,
      encoding: 'utf-8',
    }).trim() === 'true';
  const depth = isShallow ? ['--depth=1'] : [];
  execFileSync('git', ['fetch', '--quiet', ...depth, 'origin', baseRef], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  return execFileSync('git', ['show', 'FETCH_HEAD:package.json'], {
    cwd: rootDir,
    encoding: 'utf-8',
  });
}
