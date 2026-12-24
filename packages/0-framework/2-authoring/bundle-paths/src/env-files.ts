import fs from 'node:fs';
import path from 'node:path';

export function isEnvFileName(name: string): boolean {
  return name === '.env' || name.startsWith('.env.');
}

export async function leaveOutEnvFiles(directory: string): Promise<void> {
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (isEnvFileName(entry.name)) await fs.promises.rm(full, { recursive: true, force: true });
    else if (entry.isDirectory()) await leaveOutEnvFiles(full);
  }
}
