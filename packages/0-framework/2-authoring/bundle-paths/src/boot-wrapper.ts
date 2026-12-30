import * as fs from 'node:fs';
import * as path from 'node:path';
import { build, version } from 'esbuild';

/**
 * Bundles a service module into the boot wrapper, `main.mjs` in `workDir` (ADR-0008). It inlines
 * everything but Bun's own modules, and fails on an import it cannot resolve.
 */
export async function bundleBootWrapper(serviceModule: string, workDir: string): Promise<void> {
  try {
    await build({
      entryPoints: { main: serviceModule },
      outdir: workDir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['bun', 'bun:*'],
      outExtension: { '.js': '.mjs' },
    });
  } catch (error) {
    throw explainProgramFailure(error);
  }
  if (!fs.existsSync(path.join(workDir, 'main.mjs'))) {
    throw new Error(`esbuild produced no main.mjs in ${workDir}`);
  }
}

/**
 * The error for a program of esbuild that is missing, or that stops, as one of another version does (ADR-0078). esbuild's own
 * errors are about the package `esbuild`, which the app does not have. Any other error is returned as it is.
 */
export function explainProgramFailure(error: unknown): unknown {
  // Bun 1.3 fails to resolve a module with an object that is no `Error`, so this reads its fields.
  const message = fieldOf(error, 'message');
  const platform = `${process.platform}-${process.arch}`;

  if (message.startsWith('The service was stopped')) {
    return new Error(
      "esbuild's program stopped, so the service was not bundled. If the program said why, its message is printed above. " +
        `The program must have version ${version}. If ESBUILD_BINARY_PATH is set, unset it. ` +
        `If an override in the app names a version of @esbuild/${platform}, remove it. Then install the dependencies again.`,
      { cause: error },
    );
  }

  if (
    fieldOf(error, 'code') === 'MODULE_NOT_FOUND' ||
    /could not be found, and is needed by esbuild|installed esbuild for another platform/.test(
      message,
    )
  ) {
    return new Error(
      `esbuild's program for ${platform} is not installed, and the assembly needs it to bundle the service. ` +
        `It is in @esbuild/${platform}, an optional dependency of @prisma/composer. ` +
        'Install the dependencies again on this machine, without --omit=optional or --no-optional. ' +
        'If `npm ci` still leaves it out, as in CI, package-lock.json lists only another platform: ' +
        'on your own computer, delete node_modules and package-lock.json, run `npm install`, and commit the new lockfile.',
      { cause: error },
    );
  }

  return error;
}

function fieldOf(error: unknown, field: 'code' | 'message'): string {
  const value: unknown =
    typeof error === 'object' && error !== null ? Reflect.get(error, field) : undefined;
  return typeof value === 'string' ? value : '';
}
