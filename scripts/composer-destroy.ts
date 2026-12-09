#!/usr/bin/env bun
/**
 * Tears down an app deployed from the current directory, for the examples'
 * `destroy` scripts and CI cleanup. The `prisma` CLI has no destroy command,
 * so this calls the programmatic `destroy` from `@prisma/composer/control`,
 * resolved from the app's own dependencies, with the `deploy` section of
 * the app's `prisma.config.ts`: the one in the current directory, or the file
 * `--config` names. It does not look in parent directories. The entry is the
 * section's `entry`, relative to the config file, or `--entry`, relative to the
 * current directory. Alchemy runs inside this process; no child is started.
 *
 * `--environment <name>` is required, as the operation's `environment` is:
 * production is `--environment production`.
 *
 * Credentials come from PRISMA_SERVICE_TOKEN and PRISMA_WORKSPACE_ID.
 * Each step, resource and message destroy reports is one line on stderr.
 * Ctrl-C interrupts the destroy, which then fails with `DEPLOY.INTERRUPTED`.
 * Exits 2 on bad arguments. Exits 1 with the structured failure on stderr
 * when destroy fails, and with one line when the control entry or the config
 * cannot be loaded or destroy throws.
 */
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type {
  CliStructuredError,
  ComposerConfigSource,
  destroy as Destroy,
  DestroyEvent,
  DestroyStep,
} from '@prisma/composer/control';

const USAGE =
  'Usage: composer-destroy.ts --environment <name> [--entry <path>] [--name <name>] [--config <file>]';

interface DestroyRequest {
  readonly entry: string | undefined;
  readonly environment: string;
  readonly name: string | undefined;
  readonly config: string;
}

/** A failure this script reports on one line, before or around the operation. */
class ScriptFailure extends Error {}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null;
}

function hasDestroy(value: unknown): value is { readonly destroy: typeof Destroy } {
  return isRecord(value) && typeof value['destroy'] === 'function';
}

/** An object is all this script checks; the operation checks the section's fields and refuses a bad one. */
function isSectionObject(value: unknown): value is ComposerConfigSource['value'] {
  return isRecord(value);
}

/** The error's first line: Node appends a require stack to module-not-found messages. */
function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
}

function parseDestroyArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      entry: { type: 'string' },
      environment: { type: 'string' },
      name: { type: 'string' },
      config: { type: 'string' },
    },
  });
}

function parseRequest(argv: readonly string[]): DestroyRequest | string {
  let parsed: ReturnType<typeof parseDestroyArgs>;
  try {
    parsed = parseDestroyArgs(argv);
  } catch (error) {
    return messageOf(error);
  }
  const { entry, environment, name } = parsed.values;
  const config = parsed.values.config ?? 'prisma.config.ts';
  if (environment === undefined || environment === '') {
    return 'destroy requires --environment <name>; production is --environment production.';
  }
  return { entry, environment, name, config };
}

async function loadDestroy(cwd: string): Promise<typeof Destroy> {
  let control: unknown;
  try {
    const resolved = createRequire(join(cwd, 'package.json')).resolve('@prisma/composer/control');
    control = await import(pathToFileURL(resolved).href);
  } catch (error) {
    throw new ScriptFailure(
      `Could not load @prisma/composer/control from ${cwd}: ${messageOf(error)}`,
    );
  }
  if (!hasDestroy(control)) {
    throw new ScriptFailure(`@prisma/composer/control in ${cwd} does not export destroy.`);
  }
  return control.destroy;
}

async function loadComposerSection(configFile: string): Promise<ComposerConfigSource['value']> {
  let config: unknown;
  try {
    config = await import(pathToFileURL(configFile).href);
  } catch (error) {
    throw new ScriptFailure(`Could not import ${configFile}: ${messageOf(error)}`);
  }
  const exported = isRecord(config) && isRecord(config['default']) ? config['default'] : {};
  // `composer` is the section's former name.
  if (exported['deploy'] !== undefined && exported['composer'] !== undefined) {
    throw new ScriptFailure(
      `${configFile} sets both \`deploy\` and \`composer\`. Keep \`deploy\`.`,
    );
  }
  const section = exported['deploy'] ?? exported['composer'];
  if (!isSectionObject(section)) {
    throw new ScriptFailure(`${configFile} declares no \`deploy\` section.`);
  }
  return section;
}

function printFailure(failure: CliStructuredError): void {
  const envelope =
    typeof failure.toEnvelope === 'function' ? failure.toEnvelope() : { summary: failure.message };
  console.error(JSON.stringify(envelope, null, 2));
  if (failure.cause instanceof Error && failure.cause.message !== failure.message) {
    console.error(`Caused by: ${failure.cause.message}`);
  }
}

function stepText(step: DestroyStep): string {
  switch (step.name) {
    case 'assemble-service':
      return `assemble ${step.address}`;
    case 'apply-resource':
      return `${step.resourceId} (${step.resourceType}) ${step.status}`;
    default:
      return step.name;
  }
}

/** One line on stderr for an event. */
function eventLine(event: DestroyEvent, cwd: string): string {
  switch (event.kind) {
    case 'no-local-deploy-state':
      return `No prior deploy state under ${event.cwd ?? cwd}. If you deployed from a different directory, run destroy from there; otherwise this is a no-op.`;
    case 'step-started':
      return `started ${stepText(event.step)}`;
    case 'step-finished':
      return `${event.outcome === 'ok' ? 'finished' : 'failed'} ${stepText(event.step)} (${String(event.durationMs)}ms)`;
    case 'message':
      return `${event.severity}: ${event.text}`;
  }
}

function printEvents(cwd: string) {
  return (event: DestroyEvent): void => {
    console.error(eventLine(event, cwd));
  };
}

async function run(request: DestroyRequest, cwd: string): Promise<number> {
  const destroy = await loadDestroy(cwd);
  const file = resolve(cwd, request.config);
  const value = await loadComposerSection(file);
  const interrupt = new AbortController();
  const onSigint = (): void => interrupt.abort();
  process.once('SIGINT', onSigint);
  let result: Awaited<ReturnType<typeof Destroy>>;
  try {
    result = await destroy({
      config: { value, file },
      entry: request.entry,
      name: request.name,
      environment: request.environment,
      cwd,
      onEvent: printEvents(cwd),
      signal: interrupt.signal,
    });
  } catch (error) {
    throw new ScriptFailure(`destroy threw: ${messageOf(error)}`);
  } finally {
    process.off('SIGINT', onSigint);
  }
  if (!result.ok) {
    printFailure(result.failure);
    return 1;
  }
  console.log('Destroyed.');
  return 0;
}

async function main(): Promise<number> {
  const request = parseRequest(process.argv.slice(2));
  if (typeof request === 'string') {
    console.error(`${request}\n${USAGE}`);
    return 2;
  }
  try {
    return await run(request, process.cwd());
  } catch (error) {
    if (!(error instanceof ScriptFailure)) throw error;
    console.error(error.message);
    return 1;
  }
}

process.exitCode = await main();
