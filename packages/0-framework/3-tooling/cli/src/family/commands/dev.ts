/**
 * `dev` — runs the local dev loop until the user interrupts it, which is how
 * it ends normally.
 *
 * The watch loop, the emulators and the live attachments stay the operation's
 * state. What the handler owns is the boundary: the operation's events become
 * engine events, Ctrl-C reaches a running converge through `ctx.signal`, and
 * the session settles on how it actually ended. Every converge runs in this
 * process, so `console`'s stdout methods write to stderr for the whole
 * session, as they do for `deploy`. When the session no longer matches the
 * files, the handler stops it and runs this command again in a child process.
 *
 * Windows is refused inside the operation itself (DEV.PLATFORM_UNSUPPORTED),
 * which is why nothing here reads the platform.
 *
 * `dev` is credential-free: everything it starts runs on this machine.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliStructuredError } from '@internal/foundation/errors';
import type { CommandContext, EngineEvent } from '@prisma/cli-engine';
import { defineCommand, exitWithChildStatus, flag, noDataLines } from '@prisma/cli-engine';
import { notOk, ok } from '@prisma/cli-engine/protocol';
import type { ComposerConfigSource } from '../../composer-config.ts';
import { valueReadsChangeText } from '../../dev/value-reads-change-text.ts';
import type { DevEvent, DevInput, DevStep } from '../../operations/dev.ts';
import { DEV_ENVIRONMENT, type ServiceEndpoint } from '../../operations/shared.ts';
import { SecretRedaction } from '../../redaction.ts';
import { withConsoleOnStderr } from '../console-to-stderr.ts';
import type { ComposerOperations } from '../family.ts';
import { composerSection } from '../section.ts';
import { toEngineError } from '../translate-error.ts';

const STOP_STEP = "Stopping the app's services — emulators and data stay up";

/** Set in the environment of a `prisma dev` this command restarted: the file it creates when it needs restarting again. */
export const DEV_RESTART_FILE = 'PRISMA_COMPOSER_DEV_RESTART_FILE';

/** What a restarted dev writes to the restart file: it ran, or it found the app changed while it started. */
const RESTART_RUNNING = 'running';
const RESTART_STARTING = 'starting';

/** A start-up change this many times in a row, such as a build declaration that differs on each import, waits for an edit instead. */
const MAX_RESTARTS_WHILE_STARTING = 3;

/**
 * The `data` of the message that says dev restarts. The restarted process's events reach stderr, not
 * the framed stdout, so a `--json` consumer learns here that this process's stream ends.
 */
const RESTARTING = { restarting: { eventsOn: 'stderr' } } as const;

/** The events after which the running session no longer matches the files, so dev restarts. */
const RESTARTS: ReadonlySet<DevEvent['kind']> = new Set([
  'config-changed',
  'values-changed',
  'value-reads-changed',
]);

function valueReadsChangedText(
  change: Extract<DevEvent, { readonly kind: 'value-reads-changed' }>,
): string {
  return `The platform variables the app reads changed since dev started: ${valueReadsChangeText(change)}. Restarting dev.`;
}

function configChangeText(
  event: Extract<DevEvent, { readonly kind: 'config-changed' }>,
  cwd: string,
): string {
  switch (event.reason) {
    case 'file': {
      const file = event.changed ?? event.file;
      return `${path.relative(cwd, file) || file} changed.`;
    }
    case 'section':
      return "The `deploy` section's extensions, state store, entry or adapters changed.";
    case 'nodes':
      return 'A node was added to or removed from the app.';
    case 'build':
      return "A service's build changed.";
  }
}

/** Resolves when the run is asked to stop. */
function stopRequested(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function devStepId(step: DevStep): string {
  return step.name === 'converge' ? step.id : `${step.converge}.${step.resourceId}`;
}

function devStepLabel(step: DevStep): string {
  if (step.name === 'apply-resource') return `${step.status} ${step.resourceId}`;
  return step.id === 'dev.converge' ? 'converge' : step.id.replace(/^dev\.rebuild\./, 'rebuild ');
}

/** The front door, ordered by address depth (fewest dots first) then lexicographically. */
function frontDoorOrder(endpoints: readonly ServiceEndpoint[]): readonly ServiceEndpoint[] {
  return [...endpoints].sort((a, b) => {
    const depth = a.address.split('.').length - b.address.split('.').length;
    if (depth !== 0) return depth;
    return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
  });
}

/**
 * The operation's events as engine events. The legacy `[dev]` console prefix
 * is gone: these are commentary the engine renders and frames.
 */
function reportDevEvent(
  report: (event: EngineEvent) => void,
  cwd: string,
): (event: DevEvent) => void {
  let stopFailed = false;

  return (event) => {
    switch (event.kind) {
      case 'ready':
        report({ kind: 'status', subject: 'dev', status: 'ready' });
        for (const endpoint of frontDoorOrder(event.endpoints)) {
          report({
            kind: 'endpoint',
            name: endpoint.address,
            url: endpoint.url,
            ...(endpoint.devServer !== undefined
              ? { data: { devServer: endpoint.devServer } }
              : {}),
          });
        }
        return;

      case 'dev-server':
        report({
          kind: 'message',
          severity: 'info',
          text: `${event.address}: runs \`${event.command}\` in ${path.relative(cwd, event.cwd) || '.'}`,
        });
        return;

      case 'dev-server-restarted':
        report({
          kind: 'message',
          severity: 'info',
          text: `${event.address}: its environment changed; \`${event.command}\` restarted`,
        });
        return;

      case 'dev-server-output':
        report({ kind: 'message', severity: 'info', text: `[${event.address}] ${event.line}` });
        return;

      case 'unwatchable':
        // A warning rather than a note: edits under that address will not
        // rebuild anything, and nothing later says so again.
        report({
          kind: 'message',
          severity: 'warn',
          text: `${event.address} has no watchable inputs.`,
        });
        return;

      case 'target-warning':
        report({ kind: 'message', severity: 'warn', text: event.message });
        return;

      case 'rebuild-failed':
        report({ kind: 'message', severity: 'warn', text: `Rebuild failed: ${event.message}` });
        return;

      case 'config-changed':
        report({
          kind: 'message',
          severity: 'warn',
          text: `${configChangeText(event, cwd)} Restarting dev.`,
          data: RESTARTING,
        });
        return;

      case 'values-changed':
        report({
          kind: 'message',
          severity: 'warn',
          text: 'The values the config or secrets adapters return changed since dev started. Restarting dev.',
          data: RESTARTING,
        });
        return;

      case 'value-reads-changed':
        report({
          kind: 'message',
          severity: 'warn',
          text: valueReadsChangedText(event),
          data: RESTARTING,
        });
        return;

      case 'watch-error':
        report({ kind: 'message', severity: 'warn', text: `Watch error: ${event.message}` });
        return;

      case 'step-started':
        report({
          kind: 'step-started',
          step: devStepLabel(event.step),
          id: devStepId(event.step),
          ...(event.step.name === 'apply-resource'
            ? { parentId: event.step.converge, data: { resourceType: event.step.resourceType } }
            : {}),
        });
        return;

      case 'step-finished':
        report({
          kind: 'step-finished',
          step: devStepLabel(event.step),
          id: devStepId(event.step),
          outcome: event.outcome,
          data: { durationMs: event.durationMs },
        });
        return;

      case 'message':
        report({ kind: 'message', severity: event.severity, text: event.text });
        return;

      case 'converge-failed':
        report({
          kind: 'message',
          severity: 'warn',
          text: `Converge failed; the running app is untouched and dev is still watching.\n${event.message}`,
          data: { code: event.code, reasons: event.reasons },
        });
        return;

      case 'stopping':
        report({ kind: 'step-started', step: STOP_STEP, id: 'dev-stop' });
        return;

      case 'stop-error':
        stopFailed = true;
        report({
          kind: 'message',
          severity: 'warn',
          text: `A service refused to stop: ${event.message}`,
        });
        return;

      case 'stopped':
        report({
          kind: 'step-finished',
          step: STOP_STEP,
          id: 'dev-stop',
          outcome: stopFailed ? 'warning' : 'ok',
        });
        return;
    }
  };
}

/** A detached session owns nothing to stop, so a Ctrl-C before it was ready stops the app the way `prisma dev stop` does. */
async function stopDetachedApp(
  operations: ComposerOperations,
  app: Pick<DevInput, 'entry' | 'name' | 'environment'>,
  ctx: {
    readonly config: DevInput['config'];
    readonly cwd: string;
    readonly report: (event: EngineEvent) => void;
  },
): Promise<void> {
  const stopped = await operations.devStop({ ...app, config: ctx.config, cwd: ctx.cwd });
  if (stopped.ok) return;
  ctx.report({
    kind: 'message',
    severity: 'warn',
    text: `The app could not be stopped: ${stopped.failure.message} Run \`prisma dev stop\`.`,
  });
}

type DevContext = CommandContext<ComposerConfigSource>;

/** Never the app's own files: dependencies, dev and deploy state, and version control. */
const NOT_THE_APP = new Set(['node_modules', '.prisma-composer', '.alchemy', '.git']);

function appDirectories(dir: string): string[] {
  return [
    dir,
    ...fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !NOT_THE_APP.has(entry.name))
      .flatMap((entry) => appDirectories(path.join(dir, entry.name))),
  ];
}

/**
 * Resolves true when a file in `dir` or a directory under it changes, and false when the run is
 * asked to stop. A change whose file name the platform does not report counts. If the directories
 * cannot be watched it watches `configFile` alone, and resolves false if that fails too.
 */
function appChanged(
  dir: string,
  configFile: string,
  ctx: Pick<DevContext, 'signal' | 'report'>,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (ctx.signal.aborted) return resolve(false);
    let watchers: fs.FSWatcher[] = [];
    let onlyConfig = false;
    const closeAll = () => {
      for (const watcher of watchers) watcher.close();
      watchers = [];
    };
    const settle = (changed: boolean) => {
      closeAll();
      ctx.signal.removeEventListener('abort', onAbort);
      resolve(changed);
    };
    const onAbort = () => settle(false);
    const watch = (dirs: readonly string[]) => {
      try {
        for (const watched of dirs) {
          const watcher = fs.watch(watched, (_event, name) => {
            if (name === null || !NOT_THE_APP.has(name)) settle(true);
          });
          watchers.push(watcher.on('error', onError));
        }
      } catch (error) {
        onError(error);
      }
    };
    const onError = (error: unknown) => {
      closeAll();
      const reason = error instanceof Error ? error.message : String(error);
      if (onlyConfig) {
        ctx.report({
          kind: 'message',
          severity: 'warn',
          text: `dev cannot watch ${configFile} (${reason}). Run dev again.`,
        });
        return settle(false);
      }
      onlyConfig = true;
      ctx.report({
        kind: 'message',
        severity: 'warn',
        text: `dev cannot watch the app's files (${reason}). It tries again when ${configFile} changes.`,
      });
      watch([configFile]);
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      watch(appDirectories(dir));
    } catch (error) {
      onError(error);
    }
  });
}

/** What `dev` returns: nothing, because what it ran is in its `endpoint` events. */
export type DevResult = Record<never, never>;

/** dev's result whenever it ends without a failure. */
function emptyResult(ctx: Pick<DevContext, 'present'>) {
  const result: DevResult = {};
  return ok(
    ctx.present(
      { data: result },
      {
        human: () => [],
        stdout: noDataLines(
          'dev reports each node it runs as an endpoint event; `prisma dev url` prints one node’s URL',
        ),
        json: () => result,
        next: () => [],
      },
    ),
  );
}

/** How a restarted `prisma dev` ends when it stopped cleanly: by itself, or on SIGINT or SIGTERM. */
const STOPPED_STATUSES: ReadonlySet<number> = new Set([0, 130, 143]);

function stopFailed(exitCode: number): CliStructuredError {
  return new CliStructuredError(
    'DEV.STOP_FAILED',
    `The restarted \`prisma dev\` failed while it stopped, with exit code ${String(exitCode)}.`,
    {
      why: 'Its own error is above, on stderr. A service or database server it started may still be running.',
      fix: 'Run `prisma dev stop` to stop what is left of the app.',
      meta: { exitCode },
    },
  );
}

/**
 * Runs `prisma dev` again in a new process each time the previous one needs a restart. Only a new
 * process loads prisma.config.ts, the app and the extensions fresh: this one's module cache keeps them.
 */
async function superviseRestarts(ctx: DevContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-dev-'));
  const restartFile = path.join(dir, 'restart');
  const configFile = path.resolve(ctx.cwd, ctx.config.file);
  const appDir = path.dirname(configFile);
  let failedStarts = 0;
  try {
    for (;;) {
      if (ctx.signal.aborted) return emptyResult(ctx);
      // Assumes this process runs the CLI as `<runtime> <bin> dev …`: the engine tells a command nothing of its own invocation.
      const child = await ctx.spawn({
        command: process.execPath,
        args: [...process.execArgv, ...process.argv.slice(1)],
        env: { ...process.env, [DEV_RESTART_FILE]: restartFile },
      });
      const asked = fs.existsSync(restartFile) ? fs.readFileSync(restartFile, 'utf8') : undefined;
      fs.rmSync(restartFile, { force: true });
      if (ctx.signal.aborted) {
        return child.exitCode === null || STOPPED_STATUSES.has(child.exitCode)
          ? emptyResult(ctx)
          : notOk(toEngineError(stopFailed(child.exitCode)));
      }
      const interrupted = child.signal !== null || child.exitCode === 130 || child.exitCode === 143;
      if (interrupted || (asked === undefined && child.exitCode === 0)) {
        return ok(exitWithChildStatus());
      }
      failedStarts = asked === RESTART_RUNNING ? 0 : failedStarts + 1;
      if (asked !== undefined && failedStarts < MAX_RESTARTS_WHILE_STARTING) continue;
      ctx.report({
        kind: 'message',
        severity: 'warn',
        text:
          asked === undefined
            ? 'dev could not restart. It tries again when a file of the app changes.'
            : 'The app changed each time dev started. It tries again when a file of the app changes.',
      });
      failedStarts = 0;
      if (!(await appChanged(appDir, configFile, ctx))) {
        return ctx.signal.aborted ? emptyResult(ctx) : ok(exitWithChildStatus());
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const createDevCommand = (operations: ComposerOperations) =>
  defineCommand({
    maturity: 'preview',
    runsUntilStopped: true,
    maySpawn: true,
    promisedEvents: ['endpoint'],
    help: {
      summary:
        "Bring up the application whose root node is the entry module's default export, entirely on " +
        'this machine.',
      description:
        'Runs credential-free and watches the app for changes, reconverging when a ' +
        "service's build output or an app definition file (the entry module, or any app file " +
        "it loaded) changes. An edit that makes the app's root pass on an input field it " +
        'did not pass on at start needs a restart of dev, which says so. ' +
        'An edit to prisma.config.ts, or one that adds or removes a node, changes its ' +
        "extensions, adapters, the platform variables the app reads or a service's build, " +
        'restarts dev by itself, keeping emulators, data and ports. ' +
        "A service whose build adapter declares a dev server (Next.js's `next dev`, or the " +
        '`dev` command written on node()) runs that instead of its build, and its output is ' +
        'shown here, prefixed with its address. ' +
        'A node is one service, database or bucket in the app. Each node runs on a local ' +
        'emulator: a program on this machine that stands in for Prisma Cloud and runs ' +
        "services, databases or S3-compatible buckets. A node's address is its path from the app " +
        'name, with dots between names (shop.catalog.database). ' +
        'Each environment is a complete local copy of the app, with its own services, ' +
        'databases, buckets and ports; the default is dev, and copies of other environments ' +
        'run alongside it. Where each node runs is recorded in this directory: ' +
        '`prisma dev url` works from here while `prisma dev` runs, and `prisma dev stop` also ' +
        'works after `prisma dev` was killed. ' +
        'Ending `prisma dev` stops its services and database servers; data and ports are kept. ' +
        'With --detach it returns once every service answers and leaves the app running ' +
        'without watching for changes, until `prisma dev stop`.',
      examples: [
        '{bin} dev',
        '{bin} dev --fresh',
        '{bin} dev --environment test --fresh',
        '{bin} dev --detach',
        '{bin} dev --entry other-module.ts',
      ],
    },
    args: {
      flags: {
        entry: flag.string({
          brief:
            "The file whose default export is the app's root, built with appRoot(...). " +
            'Overrides `entry` in the `deploy` section of prisma.config.ts.',
          placeholder: 'path',
        }),
        name: flag.string({
          brief:
            'Run the app under this name instead of the name its root module declares. A ' +
            'different name gets its own local services, databases and buckets (default: the ' +
            "root module's name).",
          placeholder: 'name',
        }),
        environment: flag.string({
          brief:
            'The environment to run as. Each environment is a separate local copy of the app, ' +
            'so a second one, such as test, runs alongside dev and leaves its data alone.',
          placeholder: 'name',
          default: DEV_ENVIRONMENT,
        }),
        fresh: flag.boolean({
          brief:
            "Delete this app's local services, databases and buckets in the environment, and " +
            'their data, before starting. Other environments are untouched.',
        }),
        detach: flag.boolean({
          brief:
            'Return once every service answers and leave the app running without watching for ' +
            'changes. Use it in scripts, agents and CI. `prisma dev stop` stops the app.',
        }),
      },
    },
    needs: { config: composerSection },
    handler: async (args, ctx) => {
      const restartFile = ctx.env[DEV_RESTART_FILE];
      const redaction = new SecretRedaction(process.env);
      const ended = await withConsoleOnStderr(
        (text) => redaction.redact(text),
        async () => {
          let requestRestart: () => void = () => undefined;
          const restartRequested = new Promise<'restart'>((resolve) => {
            requestRestart = () => resolve('restart');
          });
          const report = reportDevEvent(ctx.report, ctx.cwd);
          const result = await operations.dev(
            {
              entry: args.flags.entry,
              config: ctx.config,
              name: args.flags.name,
              environment: args.flags.environment,
              fresh: args.flags.fresh && restartFile === undefined,
              detach: args.flags.detach,
              cwd: ctx.cwd,
              onEvent: (event) => {
                report(event);
                if (RESTARTS.has(event.kind)) requestRestart();
              },
              signal: ctx.signal,
            },
            { redaction },
          );

          // Ctrl-C during the first converge: the engine settles 130 from its
          // own record of the signal, so the interruption is only reported.
          if (!result.ok) {
            if (result.failure.code === 'DEV.CHANGED_WHILE_STARTING' && !ctx.signal.aborted) {
              ctx.report({
                kind: 'message',
                severity: 'warn',
                text: `${result.failure.message} Restarting dev.`,
                data: RESTARTING,
              });
              return RESTART_STARTING;
            }
            if (result.failure.code === 'DEV.INTERRUPTED' && ctx.signal.aborted) {
              ctx.report({
                kind: 'message',
                severity: 'warn',
                text: `${result.failure.message} ${result.failure.fix ?? ''}`.trim(),
              });
              return emptyResult(ctx);
            }
            return notOk(toEngineError(result.failure));
          }

          if (args.flags.detach) {
            if (ctx.signal.aborted) {
              await stopDetachedApp(
                operations,
                {
                  entry: args.flags.entry,
                  name: args.flags.name,
                  environment: args.flags.environment,
                },
                ctx,
              );
            }
            return emptyResult(ctx);
          }

          const reason = await Promise.race([
            stopRequested(ctx.signal).then(() => 'stop' as const),
            restartRequested,
          ]);
          await result.value.stop();
          // Ctrl-C settles 130 because the engine records the signal that fired and
          // settles at 128 + it, including for a handler that cleaned up and
          // returned. Reporting the termination is not this handler's to do.
          return reason === 'restart' && !ctx.signal.aborted ? RESTART_RUNNING : emptyResult(ctx);
        },
      );
      if (typeof ended !== 'string') return ended;
      if (restartFile === undefined) return superviseRestarts(ctx);
      fs.writeFileSync(restartFile, ended);
      return emptyResult(ctx);
    },
  });
