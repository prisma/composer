/**
 * Runs a build with esbuild, and says what to install when esbuild's program is missing. The program
 * is an optional dependency, one package per platform. Without it, esbuild throws an error about a
 * package `esbuild`, which the app does not have.
 */
export async function runEsbuild<T>(build: () => Promise<T>): Promise<T> {
  try {
    return await build();
  } catch (error) {
    if (!(error instanceof Error) || !isMissingProgram(error)) throw error;
    const platform = `${process.platform}-${process.arch}`;
    throw new Error(
      `esbuild's program for ${platform} is not installed, and the assembly needs it to bundle the service. ` +
        `It is in @esbuild/${platform}, an optional dependency of @prisma/composer. ` +
        'Install the dependencies again on this machine, with optional dependencies.',
      { cause: error },
    );
  }
}

function isMissingProgram(error: Error): boolean {
  return (
    ('code' in error && error.code === 'MODULE_NOT_FOUND') ||
    /could not be found, and is needed by esbuild|installed esbuild for another platform/.test(
      error.message,
    )
  );
}
