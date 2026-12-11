import { spawn } from 'node:child_process';

/** `message` with each text in `hidden` replaced by `<hidden>`, in one pass, longest first, so a text that contains another is hidden whole. */
function hideAll(message: string, hidden: readonly string[]): string {
  const texts = [...new Set(hidden.filter((text) => text.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  if (texts.length === 0) return message;
  const pattern = texts.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return message.replace(new RegExp(pattern, 'g'), '<hidden>');
}

/**
 * Runs `command` with `sh -c` in `cwd`, and fails with its output unless it exits with code 0.
 * `failure` names what did not happen, such as "did not build". Each text in `hidden` is replaced
 * by `<hidden>` in the error.
 */
export function runCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  failure: string,
  hidden: readonly string[] = [],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
      const message = `${failure}: \`${command}\` in ${cwd} ${ended}.${output.length > 0 ? `\n${output}` : ''}`;
      reject(new Error(hideAll(message, hidden)));
    });
  });
}
