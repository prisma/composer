import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { version } from 'esbuild';
import { explainProgramFailure } from './boot-wrapper.ts';

const PLATFORM = `${process.platform}-${process.arch}`;

function failedResolve(): unknown {
  try {
    createRequire(import.meta.url).resolve('a-package-that-is-not-installed');
  } catch (error) {
    return error;
  }
  throw new Error('the package was found');
}

describe('explainProgramFailure', () => {
  test.each([
    ['a failed require.resolve, as esbuild throws it', failedResolve()],
    [
      'esbuild naming the package',
      new Error(`The package "@esbuild/${PLATFORM}" could not be found, and is needed by esbuild.`),
    ],
    [
      'esbuild finding the package of another platform',
      new Error(
        "\nYou installed esbuild for another platform than the one you're currently using.",
      ),
    ],
  ])('a missing program is named, with what to do: %s', (_name, error) => {
    const explained = explainProgramFailure(error);
    expect(explained).toHaveProperty('cause', error);
    expect(String(explained)).toContain(`@esbuild/${PLATFORM}`);
    expect(String(explained)).toContain('Install the dependencies again on this machine');
  });

  // A program of another version prints a message and exits. Windows cannot run a script as a program.
  test.skipIf(process.platform === 'win32')(
    'a program that stops is named, with the version it must have',
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-wrapper-'));
      const program = path.join(dir, 'esbuild');
      fs.writeFileSync(program, '#!/bin/sh\necho "does not match binary version" >&2\nexit 1\n', {
        mode: 0o755,
      });
      fs.writeFileSync(path.join(dir, 'service.ts'), 'export default {};\n');
      const module = path.join(import.meta.dirname, 'boot-wrapper.ts');
      const script = `
        const { bundleBootWrapper } = await import(${JSON.stringify(module)});
        await bundleBootWrapper(${JSON.stringify(path.join(dir, 'service.ts'))}, ${JSON.stringify(dir)})
          .catch((error) => console.log(error.message));
      `;

      const { stdout, stderr } = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, ESBUILD_BINARY_PATH: program },
      });
      fs.rmSync(dir, { recursive: true, force: true });

      expect(stderr).toContain('does not match binary version');
      expect(stdout).toContain("esbuild's program stopped");
      expect(stdout).toContain(`must have version ${version}`);
      expect(stdout).toContain('ESBUILD_BINARY_PATH');
    },
  );

  test('a build that failed keeps its own error', () => {
    const error = new Error('Build failed with 1 error: Could not resolve "./not-there.ts"');
    expect(explainProgramFailure(error)).toBe(error);
  });
});
