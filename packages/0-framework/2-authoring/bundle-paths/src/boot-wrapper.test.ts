import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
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

  test('a program of another version is named with the version it must have', () => {
    const error = new Error(
      'Cannot start service: Host version "0.28.2" does not match binary version "0.21.5"',
    );
    const explained = String(explainProgramFailure(error));
    expect(explained).toContain("needs esbuild's program in version 0.28.2, and found 0.21.5");
    expect(explained).toContain('ESBUILD_BINARY_PATH');
  });

  test('a build that failed keeps its own error', () => {
    const error = new Error('Build failed with 1 error: Could not resolve "./not-there.ts"');
    expect(explainProgramFailure(error)).toBe(error);
  });
});
