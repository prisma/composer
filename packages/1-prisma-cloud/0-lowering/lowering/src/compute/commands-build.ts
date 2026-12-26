import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BuildAdapter } from '@internal/core';
import type { AssembleInput, Bundle, DevServer, ServeInput } from '@internal/core/deploy';
import type { NodeBuildAdapter } from '@internal/node';
import { assemble as assembleNodeBuild } from '@internal/node/control';
import type { ServiceBuildError } from '@prisma/compute-sdk/service';
import { runCommand } from '../run-command.ts';

/** The build type of a template Service: built and started by the commands its author wrote. */
export const COMMANDS_BUILD_TYPE = 'commands';

/** A Service built by running the commands its author wrote in `prisma.config.ts`. `dir` resolves against the folder of `prisma.config.ts`. */
export interface CommandsBuildAdapter extends BuildAdapter {
  readonly type: typeof COMMANDS_BUILD_TYPE;
  readonly dir: string;
  /** `null` when the Service has nothing to install. */
  readonly install: string | null;
  /** `null` when the Service has no build step. */
  readonly build: string | null;
  /** The command that starts the Service. A Service has this or `static`. */
  readonly start?: string;
  /** A folder of static files to serve, relative to the Service folder. A Service has this or `start`. */
  readonly static?: string;
  readonly port?: number;
}

const isCommand = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

function isCommandsBuild(build: BuildAdapter): build is CommandsBuildAdapter {
  return (
    build.type === COMMANDS_BUILD_TYPE &&
    'dir' in build &&
    typeof build.dir === 'string' &&
    'install' in build &&
    (build.install === null || isCommand(build.install)) &&
    'build' in build &&
    (build.build === null || isCommand(build.build)) &&
    'start' in build !== 'static' in build &&
    (!('start' in build) || isCommand(build.start)) &&
    (!('static' in build) || isCommand(build.static)) &&
    (!('port' in build) || build.port === undefined || typeof build.port === 'number')
  );
}

function commandsBuildOf(build: BuildAdapter): CommandsBuildAdapter {
  if (!isCommandsBuild(build)) {
    throw new Error(
      `@prisma/composer-prisma-cloud: expected a "${COMMANDS_BUILD_TYPE}" build adapter with a dir, a non-empty or null install command, a non-empty or null build command, and either a non-empty start command or a static folder, got a "${build.type}" build adapter without them.`,
    );
  }
  return build;
}

const serviceDirOf = (build: CommandsBuildAdapter, configDirectory: string): string =>
  path.resolve(configDirectory, build.dir);

function buildFailedMessage(address: string, serviceDir: string, error: ServiceBuildError): string {
  const output = error.commandOutput === undefined ? '' : `\n${error.commandOutput}`;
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
  const { buildService, excludedFromBuildOutput, resolveServiceBuildSettings } = await import(
    '@prisma/compute-sdk/service'
  );
  const config = {
    ...(build.install !== null ? { install: build.install } : {}),
    build: build.build,
    ...(build.start !== undefined ? { start: build.start } : {}),
    ...(build.static !== undefined ? { static: build.static } : {}),
    ...(build.port !== undefined ? { port: build.port } : {}),
  };
  if (build.install === null) {
    // The Compute SDK has no `install: null`: without an install it picks one whenever there are dependencies.
    const read = (file: string): string | null => {
      const filePath = path.join(serviceDir, file);
      return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
    };
    const { install } = await resolveServiceBuildSettings(read, config);
    if (install.value !== null) {
      throw new Error(
        `the Service "${input.address}" sets \`install: null\`, but ${path.join(serviceDir, 'package.json')} has dependencies to install. Write the command that installs them, such as \`${install.value}\`.`,
      );
    }
  }
  const built = await buildService({ dir: serviceDir, config });
  // A note can name the cause of a failed build, such as a package.json that cannot be read.
  const { notes } = (built.isErr() ? built.error : built.value).settings;
  for (const note of notes) input.warn?.(note);
  if (built.isErr()) throw new Error(buildFailedMessage(input.address, serviceDir, built.error));
  const { output } = built.value;

  await fs.promises.mkdir(input.cwd, { recursive: true });
  const cwd = await fs.promises.realpath(input.cwd);
  const composerDir = path.join(cwd, COMPOSER_DIR);
  const outputCopy = path.join(composerDir, 'builds', input.address);
  await fs.promises.rm(outputCopy, { recursive: true, force: true });
  await copyBuildOutput(
    output.dir,
    outputCopy,
    new Set([composerDir, path.join(cwd, '.alchemy')]),
    excludedFromBuildOutput,
  );

  const builtOutput: NodeBuildAdapter = {
    extension: '@prisma/composer/node',
    type: 'node',
    module: wrapperModule,
    dir: outputCopy,
    entry: output.entrypoint,
  };
  return assembleNodeBuild({ ...input, build: builtOutput });
}

const runBuild = (address: string, command: string, cwd: string): Promise<void> =>
  runCommand(command, cwd, process.env, `the Service "${address}" did not build`);

/**
 * Under `prisma dev`: runs the build command in the Service folder, then serves the start command, each as written.
 * A static site has no dev server: it is assembled as a deploy assembles it, so the SDK's launcher serves its folder.
 */
export async function serve(input: ServeInput): Promise<DevServer | undefined> {
  const build = commandsBuildOf(input.build);
  const { start } = build;
  if (start === undefined) return undefined;
  const cwd = serviceDirOf(build, input.configDirectory);
  if (build.build !== null) await runBuild(input.address, build.build, cwd);
  const argv = ['sh', '-c', start];
  return { cwd, argv: () => argv, display: start };
}
