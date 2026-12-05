/**
 * The build descriptor of a Service written with `service()` in `simpleConfig()`. Its author wrote
 * the commands that build and start it; the Compute SDK runs them and writes the build output, as
 * the prisma CLI's zero-configuration deploy does. With `start` stated, the SDK detects no
 * framework and infers no start. The build output is then assembled as `node({ dir, entry })`
 * assembles a built directory.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BuildAdapter } from '@internal/core';
import type { AssembleInput, Bundle, DevServer, ServeInput } from '@internal/core/deploy';
import type { NodeBuildAdapter } from '@internal/node';
import { assemble as assembleNodeBuild } from '@internal/node/control';
import type { ServiceBuildError } from '@prisma/compute-sdk/service';

/** The build type of a Service written with `service()`. */
export const SERVICE_BUILD_TYPE = 'service';

/** A Service built by running the commands its author wrote. Paths resolve against the directory of `prisma.config.ts`. */
export interface ServiceBuildAdapter extends BuildAdapter {
  readonly type: typeof SERVICE_BUILD_TYPE;
  /** The Service folder, relative to the directory of `prisma.config.ts`. */
  readonly dir: string;
  readonly install?: string;
  readonly build: string;
  readonly start: string;
  readonly port?: number;
}

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

function isServiceBuild(build: BuildAdapter): build is ServiceBuildAdapter {
  return (
    build.type === SERVICE_BUILD_TYPE &&
    'dir' in build &&
    typeof build.dir === 'string' &&
    'build' in build &&
    typeof build.build === 'string' &&
    'start' in build &&
    typeof build.start === 'string' &&
    optionalString('install' in build ? build.install : undefined) &&
    (!('port' in build) || build.port === undefined || typeof build.port === 'number')
  );
}

function serviceBuildOf(build: BuildAdapter): ServiceBuildAdapter {
  if (!isServiceBuild(build)) {
    throw new Error(
      `@prisma/composer-prisma-cloud: expected a "${SERVICE_BUILD_TYPE}" build adapter, got "${build.type}".`,
    );
  }
  return build;
}

const serviceDirOf = (build: ServiceBuildAdapter, configDirectory: string): string =>
  path.resolve(configDirectory, build.dir);

function buildFailedMessage(serviceDir: string, error: ServiceBuildError): string {
  const output = error.commandOutput === undefined ? '' : `\n${error.commandOutput}`;
  return `the Service in ${serviceDir} did not build (${error.code}): ${error.message}${output}`;
}

/**
 * Copies the build output, leaving out what the SDK says never goes into one and the
 * directories this deploy writes to, which sit inside it when the build output is the
 * whole Service folder. A symbolic link is copied as a link; assembly checks where it points.
 */
async function copyBuildOutput(
  from: string,
  to: string,
  skip: ReadonlySet<string>,
  excluded: (name: string) => boolean,
): Promise<void> {
  await fs.promises.mkdir(to, { recursive: true });
  for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (excluded(entry.name) || skip.has(source)) continue;
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) {
      await fs.promises.symlink(await fs.promises.readlink(source), target);
    } else if (entry.isDirectory()) {
      await copyBuildOutput(source, target, skip, excluded);
    } else if (entry.isFile()) {
      await fs.promises.copyFile(source, target);
    } else {
      throw new Error(`the build output contains an unsupported filesystem entry: ${source}`);
    }
  }
}

export async function assemble(input: AssembleInput): Promise<Bundle> {
  const build = serviceBuildOf(input.build);
  const serviceDir = serviceDirOf(build, input.configDirectory);
  const { buildService, excludedFromBuildOutput } = await import('@prisma/compute-sdk/service');
  const built = await buildService({
    dir: serviceDir,
    config: {
      ...(build.install !== undefined ? { install: build.install } : {}),
      build: build.build,
      start: build.start,
      ...(build.port !== undefined ? { port: build.port } : {}),
    },
  });
  if (built.isErr()) throw new Error(buildFailedMessage(serviceDir, built.error));
  const { output } = built.value;

  const composerDir = path.join(input.cwd, '.prisma-composer');
  const outputCopy = path.join(composerDir, 'builds', input.address);
  await fs.promises.rm(outputCopy, { recursive: true, force: true });
  await copyBuildOutput(
    output.dir,
    outputCopy,
    new Set([composerDir, path.join(input.cwd, '.alchemy')]),
    excludedFromBuildOutput,
  );
  input.report?.({ output: output.kind });

  const builtOutput: NodeBuildAdapter = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: build.module,
    dir: outputCopy,
    entry: output.entrypoint,
  };
  return assembleNodeBuild({ ...input, build: builtOutput });
}

/**
 * Under `prisma dev`: the build command, then the start command, in the Service folder. Each runs
 * as the author wrote it, in its own shell; the start replaces the outer shell, so stopping the
 * service stops it.
 */
export async function serve(input: ServeInput): Promise<DevServer> {
  const build = serviceBuildOf(input.build);
  const argv = ['sh', '-c', 'sh -c "$0" && exec sh -c "$1"', build.build, build.start];
  return {
    cwd: serviceDirOf(build, input.configDirectory),
    argv: () => argv,
    display: `${build.build} && ${build.start}`,
  };
}
