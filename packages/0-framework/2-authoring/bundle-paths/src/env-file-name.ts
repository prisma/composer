export function isEnvFileName(name: string): boolean {
  return name === '.env' || name.startsWith('.env.');
}
