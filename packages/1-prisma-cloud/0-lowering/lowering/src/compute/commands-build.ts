import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BuildAdapter } from '@internal/core';
import type { AssembleInput, Bundle, DevServer, ServeInput } from '@internal/core/deploy';
import type { NodeBuildAdapter } from '@internal/node';
import { assemble as assembleNodeBuild } from '@internal/node/control';
import type { ServiceBuildError } from '@prisma/compute-sdk/service';

/** The build type of a template Service: built and started by the commands its author wrote. */
export const COMMANDS_BUILD_TYPE = 'commands';

/** A Service built by running the commands its author wrote in `prisma.config.ts`. `dir` resolves against the folder of `prisma.config.ts`. */
export interface CommandsBuildAdapter extends BuildAdapter {
  readonly type: typeof COMMANDS_BUILD_TYPE;
  readonly dir: string;
  readonly install: string;
  readonly build: string;
  readonly start: string;
  readonly port?: number;
}

const isCommand = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

function isCommandsBuild(build: BuildAdapter): build is CommandsBuildAdapter {
  return (
    build.type === COMMANDS_BUILD_TYPE &&
    'dir' in build &&
    typeof build.dir === 'string' &&
    'install' in build &&
    isCommand(build.install) &&
    'build' in build &&
    isCommand(build.build) &&
    'start' in build &&
    isCommand(build.start) &&
    (!('port' in build) || build.port === undefined || typeof build.port === 'number')
  );
}

function commandsBuildOf(build: BuildAdapter): CommandsBuildAdapter {
  if (!isCommandsBuild(build)) {
    throw new Error(
      `@prisma/composer-prisma-cloud: expected a "${COMMANDS_BUILD_TYPE}" build adapter with a dir and non-empty install, build and start commands, got a "${build.type}" build adapter without them.`,
    );
  }
  return build;
}

const serviceDirOf = (build: CommandsBuildAdapter, configDirectory: string): string =>
  path.resolve(configDirectory, build.dir);

function buildFailedMessage(address: string, serviceDir: string, error: ServiceBuildError): string {
  const output = error.output === undefined ? '' : `\n${error.output}`;
  return `the Service "${address}" in ${serviceDir} did not build (${error.code}): ${error.message}${output}`;
}

/** The folder each deploy stages its builds in, under its working directory. */
const COMPOSER_DIR = '.prisma-composer';

/** Copies the build output as it is, without the SDK's excluded names, any staging folder, or the paths in `skip`. */
async function copyBuildOutput(
  from: string,
  to: string,
  skip: ReadonlySet<string>,
  excluded: (name: string) => boolean,
): Promise<void> {
  await fs.promises.mkdir(to, { recursive: true });
  for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (excluded(entry.name) || entry.name === COMPOSER_DIR || skip.has(source)) continue;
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

/** Builds the Service with the Compute SDK and assembles its output, with the boot wrapper built from `wrapperModule`. */
export async function assemble(input: AssembleInput, wrapperModule: string): Promise<Bundle> {
  const build = commandsBuildOf(input.build);
  const serviceDir = serviceDirOf(build, input.configDirectory);
  const { buildService, excludedFromArtifact } = await import('@prisma/compute-sdk/service');
  const built = await buildService({
    dir: serviceDir,
    config: {
      install: build.install,
      build: build.build,
      start: build.start,
      ...(build.port !== undefined ? { port: build.port } : {}),
    },
  });
  if (built.isErr()) throw new Error(buildFailedMessage(input.address, serviceDir, built.error));
  const { artifact } = built.value;

  await fs.promises.mkdir(input.cwd, { recursive: true });
  const cwd = await fs.promises.realpath(input.cwd);
  const composerDir = path.join(cwd, COMPOSER_DIR);
  const outputCopy = path.join(composerDir, 'builds', input.address);
  await fs.promises.rm(outputCopy, { recursive: true, force: true });
  await copyBuildOutput(
    await fs.promises.realpath(artifact.dir),
    outputCopy,
    new Set([composerDir, path.join(cwd, '.alchemy')]),
    excludedFromArtifact,
  );

  const builtOutput: NodeBuildAdapter = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: wrapperModule,
    dir: outputCopy,
    entry: artifact.entrypoint,
  };
  return assembleNodeBuild({ ...input, build: builtOutput });
}

function runBuild(address: string, command: string, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const ended =
        signal === null ? `exited with code ${String(code)}` : `was stopped by ${signal}`;
      reject(
        new Error(
          `the Service "${address}" did not build: \`${command}\` in ${cwd} ${ended}.${output.length > 0 ? `\n${output}` : ''}`,
        ),
      );
    });
  });
}

/** Under `prisma dev`: runs the build command in the Service folder, then serves the start command, each as written. */
export async function serve(input: ServeInput): Promise<DevServer> {
  const build = commandsBuildOf(input.build);
  const cwd = serviceDirOf(build, input.configDirectory);
  await runBuild(input.address, build.build, cwd);
  const argv = ['sh', '-c', build.start];
  return { cwd, argv: () => argv, display: build.start };
}
