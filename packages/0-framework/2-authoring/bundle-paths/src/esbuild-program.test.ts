import { describe, expect, test } from 'bun:test';
import { runEsbuild } from './esbuild-program.ts';

const failWith = (error: Error) =>
  runEsbuild(() => {
    // esbuild throws at once when it finds no program; it does not reject.
    throw error;
  }).catch((thrown: unknown) => thrown);

describe('runEsbuild', () => {
  test.each([
    Object.assign(new Error("Cannot find module 'esbuild'"), { code: 'MODULE_NOT_FOUND' }),
    new Error('The package "@esbuild/linux-x64" could not be found, and is needed by esbuild.'),
    new Error("\nYou installed esbuild for another platform than the one you're currently using."),
  ])('a missing program is named, with what to do: %p', async (error) => {
    const thrown = await failWith(error);
    expect(thrown).toMatchObject({ cause: error });
    expect(String(thrown)).toContain(`@esbuild/${process.platform}-${process.arch}`);
    expect(String(thrown)).toContain('Install the dependencies again on this machine');
  });

  test('a build that failed keeps its own error', async () => {
    const error = new Error('Build failed with 1 error: Could not resolve "./not-there.ts"');
    expect(await failWith(error)).toBe(error);
  });
});
