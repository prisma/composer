/**
 * An edit to `prisma.config.ts` that holds the app restarts `prisma dev` by
 * itself: the old services stop, the new root runs, and Ctrl-C afterwards
 * still ends it cleanly. Run through the installed `prisma` host on real
 * emulators in a temporary emulators directory.
 *
 * A standalone script, not a `bun test` file, for the reason given in
 * local-dev.integration.ts.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { prismaCloud } from '@prisma/composer-prisma-cloud/control';
import { prismaBinDir } from './spawn-prisma.ts';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

const integrationDir = path.resolve(import.meta.dir, '..');
const appDir = path.join(integrationDir, '.local-dev-restart');
const logPath = path.join(appDir, 'session.log');
const CLI_BIN = path.join(prismaBinDir(integrationDir), 'prisma');
const READY_TIMEOUT_MS = 180_000;
const EXIT_TIMEOUT_MS = 60_000;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-dev-restart-'));
const emulatorsDir = path.join(tempRoot, 'emulators');
const APP = 'localdevrestart';
let sessionPid: number | undefined;

/** The config with the app written in it; `withWeb` adds the web service and what it depends on. */
function configSource(withWeb: boolean): string {
  const fixtures = '../test/fixtures/local-dev';
  return `import { appRoot } from '@prisma/composer';
import { defineConfig as composer } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { bucket, rawPostgres, variable } from '@prisma/composer-prisma-cloud';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { type } from 'arktype';
import { definePrismaConfig } from 'prisma/config';
import bgService from '${fixtures}/bg-service.ts';
import webService from '${fixtures}/web-service.ts';

export default definePrismaConfig({
  composer: composer({
    app: appRoot('${APP}', ({ provision }) => {
      const apiKey = provision(variable.secret({ name: 'LOCALDEV_FIXTURE_API_KEY' }));
      provision(bgService, { input: { apiKey } });
      ${
        withWeb
          ? `provision(webService, {
        deps: { db: provision(rawPostgres({ name: 'appdb' })), store: provision(bucket({ name: 'files' })) },
        input: {
          greeting: provision(variable({ name: 'LOCALDEV_FIXTURE_GREETING' })),
          smtpPort: provision(variable({ name: 'LOCALDEV_FIXTURE_SMTP_PORT', schema: type('number') })),
        },
      });`
          : 'void [webService, rawPostgres, bucket, type];'
      }
    }),
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
  }),
});
`;
}

function env(): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    ...process.env,
    PRISMA_COMPOSER_EMULATORS_DIR: emulatorsDir,
    LOCALDEV_FIXTURE_API_KEY: 'restart-proof',
  };
  delete result['PRISMA_WORKSPACE_ID'];
  delete result['PRISMA_SERVICE_TOKEN'];
  delete result['PRISMA_REGION'];
  return result;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acceptsConnection(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

function sessionLog(): string {
  try {
    return fs.readFileSync(logPath, 'utf8');
  } catch {
    return '';
  }
}

function frames(): { kind?: string; subject?: string; status?: string; text?: string }[] {
  return sessionLog()
    .split('\n')
    .flatMap((line) => {
      if (!line.startsWith('{')) return [];
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

const readyCount = () =>
  frames().filter((f) => f.kind === 'status' && f.subject === 'dev' && f.status === 'ready').length;
const restartCount = () =>
  frames().filter((f) => f.kind === 'message' && f.text?.endsWith('Restarting dev.') === true)
    .length;

async function waitUntil(done: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    const failed = frames().find(
      (f) => f.kind === 'message' && f.text?.startsWith('dev could not restart'),
    );
    if (failed !== undefined) throw new Error(`${what}: ${failed.text ?? ''}`);
    if (Date.now() > deadline) throw new Error(`${what} within ${String(timeoutMs)}ms`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

interface ServiceProcess {
  readonly port: number;
  readonly pid: number;
}

/** The running processes of the Compute emulator's instances, read from its documented `GET /instances`. */
async function serviceProcesses(): Promise<readonly ServiceProcess[]> {
  const { port } = JSON.parse(fs.readFileSync(path.join(emulatorsDir, 'compute.json'), 'utf8')) as {
    port: number;
  };
  const res = await fetch(`http://127.0.0.1:${String(port)}/instances`);
  const instances = (await res.json()) as { port: number; pid?: number }[];
  return instances.flatMap((i) => (i.pid === undefined ? [] : [{ port: i.port, pid: i.pid }]));
}

async function main(): Promise<void> {
  console.log('local dev: an edit to prisma.config.ts restarts prisma dev');
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'prisma.config.ts'), configSource(false));

  const logFd = fs.openSync(logPath, 'w');
  const child = spawn(CLI_BIN, ['dev', '--fresh', '--json'], {
    cwd: appDir,
    env: env(),
    stdio: ['ignore', logFd, logFd],
    detached: true,
  });
  fs.closeSync(logFd);
  const pid = child.pid;
  assert(pid !== undefined, 'prisma dev started');
  sessionPid = pid;
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code, signal) => resolve(code ?? (signal === null ? null : 128)));
  });

  await waitUntil(() => readyCount() === 1, READY_TIMEOUT_MS, 'prisma dev was not ready');
  const before = await serviceProcesses();
  assert(before.length === 1, `only bkg runs first (got ${JSON.stringify(before)})`);

  fs.writeFileSync(path.join(appDir, 'prisma.config.ts'), configSource(true));
  await waitUntil(() => readyCount() === 2, READY_TIMEOUT_MS, 'prisma dev did not restart');
  const after = await serviceProcesses();
  assert(after.length === 2, `bkg and web run after the restart (got ${JSON.stringify(after)})`);
  for (const { port } of after) {
    assert(await acceptsConnection(port), `service port ${String(port)} answers after the restart`);
  }
  for (const old of before) {
    assert(!isAlive(old.pid), `the first session's service process ${String(old.pid)} is gone`);
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert(restartCount() === 1, `one save restarts once (got ${String(restartCount())})`);
  assert(readyCount() === 2, `no second restart followed (got ${String(readyCount())} ready)`);

  process.kill(-pid, 'SIGINT');
  const code = await Promise.race([
    exited,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('prisma dev did not exit')), EXIT_TIMEOUT_MS),
    ),
  ]);
  assert(code === 130, `prisma dev exits 130 after a restart (got ${String(code)})`);
  for (const service of after) {
    assert(!isAlive(service.pid), `service process ${String(service.pid)} is gone`);
    assert(
      !(await acceptsConnection(service.port)),
      `service port ${String(service.port)} is free`,
    );
  }
  console.log('PASS: an edit to prisma.config.ts restarts prisma dev once, with the new root');
}

/** Ends a `prisma dev` that a failure left running, with every process in its group. */
async function endSession(): Promise<void> {
  if (sessionPid === undefined || !isAlive(sessionPid)) return;
  const group = -sessionPid;
  process.kill(group, 'SIGTERM');
  const deadline = Date.now() + 5_000;
  while (isAlive(sessionPid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (isAlive(sessionPid)) process.kill(group, 'SIGKILL');
}

async function stopEmulator(name: string): Promise<void> {
  const file = path.join(emulatorsDir, `${name}.json`);
  if (!fs.existsSync(file)) return;
  const { pid } = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number };
  if (isAlive(pid)) process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 5_000;
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (isAlive(pid)) process.kill(pid, 'SIGKILL');
}

/** Ends a leftover session, deletes the app's instances through the target's own teardown, then ends the emulators. */
async function cleanUp(): Promise<void> {
  await endSession();
  process.chdir(appDir);
  process.env['PRISMA_COMPOSER_EMULATORS_DIR'] = emulatorsDir;
  const localTarget = prismaCloud().localTarget;
  if (localTarget !== undefined) {
    const target = await localTarget();
    const container = await target.container.ensure({ appName: APP, environment: 'dev' });
    await target.teardown?.({ container, environment: 'dev' }).catch((error: unknown) => {
      console.error(`teardown failed: ${String(error)}`);
    });
  }
  for (const name of ['compute', 'buckets', 'postgres']) await stopEmulator(name);
  process.chdir(integrationDir);
  fs.rmSync(tempRoot, { recursive: true, force: true });
  if (process.exitCode === 0) fs.rmSync(appDir, { recursive: true, force: true });
}

main()
  .then(() => {
    process.exitCode = 0;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    console.error('\n--- session.log (tail) ---');
    console.error(sessionLog().split('\n').slice(-60).join('\n'));
    process.exitCode = 1;
  })
  .finally(cleanUp);
