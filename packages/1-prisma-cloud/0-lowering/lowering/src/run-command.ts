import { type ChildProcess, spawn } from 'node:child_process';

/** How long a stopped command's processes have to end after SIGTERM before they get SIGKILL. */
const STOP_GRACE_MS = 3000;
const GROUP_POLL_MS = 50;

/** `message` with each text in `hidden` replaced by `<hidden>`, in one pass, longest first, so a text that contains another is hidden whole. */
function hideAll(message: string, hidden: readonly string[]): string {
  const texts = [...new Set(hidden.filter((text) => text.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  if (texts.length === 0) return message;
  const pattern = texts.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return message.replace(new RegExp(pattern, 'g'), '<hidden>');
}

/** Signals the child's whole process group, so a shell's children stop with it. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** Whether any process is left in the group `pid` led. False where process groups are unsupported. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits up to `graceMs` for the group `pid` led to empty, then kills what is left. */
async function drainGroup(pid: number, graceMs: number): Promise<void> {
  const deadline = Date.now() + graceMs;
  while (groupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
  if (!groupAlive(pid)) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group emptied between the check and the kill.
  }
}

/**
 * Runs `command` with `sh -c` in `cwd`, and fails with its output unless it exits with code 0.
 * `failure` names what did not happen, such as "did not build". Each text in `hidden` is replaced
 * by `<hidden>` in the error. When `signal` aborts, every process in the command's process group
 * gets SIGTERM, then SIGKILL after a few seconds, and the run fails once they have ended. A process
 * that moves to another group, such as with `setsid`, is not stopped.
 */
export function runCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  failure: string,
  hidden: readonly string[] = [],
  signal?: AbortSignal,
): Promise<void> {
  const cancelled = () =>
    new Error(
      hideAll(
        `${failure}: \`${command}\` in ${cwd} was stopped because the update was cancelled.`,
        hidden,
      ),
    );
  if (signal?.aborted === true) return Promise.reject(cancelled());

  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: signal !== undefined,
    });
    let stopping: Promise<void> | undefined;
    const stop = () => {
      signalGroup(child, 'SIGTERM');
      stopping = child.pid === undefined ? Promise.resolve() : drainGroup(child.pid, STOP_GRACE_MS);
    };
    signal?.addEventListener('abort', stop, { once: true });

    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on('error', (error) => {
      signal?.removeEventListener('abort', stop);
      reject(error);
    });
    child.on('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', stop);
      if (stopping !== undefined) {
        void stopping.then(() => reject(cancelled()));
        return;
      }
      if (code === 0) {
        resolve();
        return;
      }
      const ended =
        exitSignal === null ? `exited with code ${String(code)}` : `was stopped by ${exitSignal}`;
      const message = `${failure}: \`${command}\` in ${cwd} ${ended}.${output.length > 0 ? `\n${output}` : ''}`;
      reject(new Error(hideAll(message, hidden)));
    });
  });
}
