// The ambient environment of whatever runtime hosts the bundle. Declared
// structurally so this entry imports no runtime's types.
declare const process: { env: Record<string, string | undefined> };

/** The reserved env var the target writes the accepted key set to. */
export const RPC_ACCEPTED_KEYS_ENV = 'COMPOSER_RPC_ACCEPTED_KEYS';

/** The provisioned accepted key set, or undefined when the deploy never provisioned one (local/test). */
function acceptedKeys(): readonly string[] | undefined {
  const raw = process.env[RPC_ACCEPTED_KEYS_ENV];
  if (raw === undefined || raw === '') return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return []; // provisioned but unreadable → accept nothing
  }
  return Array.isArray(parsed) && parsed.every((key): key is string => typeof key === 'string')
    ? parsed
    : [];
}

/**
 * Length-independent constant-time string equality — no early exit on the
 * first mismatched character or on a length difference, so a caller cannot
 * time its way toward a valid key. No `node:crypto`, to keep this module
 * runtime-agnostic.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i++) {
    diff |= (i < a.length ? a.charCodeAt(i) : 0) ^ (i < b.length ? b.charCodeAt(i) : 0);
  }
  return diff === 0;
}

/** Whether `presented` is a member of `accepted` — always compares against every key. */
function isAcceptedKey(presented: string, accepted: readonly string[]): boolean {
  let matched = false;
  for (const key of accepted) {
    matched = constantTimeEquals(presented, key) || matched;
  }
  return matched;
}

/**
 * Checks a presented service key against the keys the deploy issued to this
 * service's callers. `unprovisioned` means that no deploy wrote a set (local
 * runs and tests), so the key proves nothing.
 */
export function checkServiceKey(presented: string): 'accepted' | 'refused' | 'unprovisioned' {
  const accepted = acceptedKeys();
  if (accepted === undefined) return 'unprovisioned';
  return isAcceptedKey(presented, accepted) ? 'accepted' : 'refused';
}
