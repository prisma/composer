/** The keys a deploy stored as a JSON list, or undefined when it stored none. */
function acceptedKeys(stored: string | undefined): readonly string[] | undefined {
  if (stored === undefined || stored === '') return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return []; // stored but unreadable: accept nothing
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
 * Checks a presented key against the set of accepted keys that a deploy
 * stored. `unprovisioned` means that there is no set, so the key proves
 * nothing: a caller that grants something must require `accepted`.
 */
export function checkAcceptedKey(
  presented: string,
  stored: string | undefined,
): 'accepted' | 'refused' | 'unprovisioned' {
  const accepted = acceptedKeys(stored);
  if (accepted === undefined) return 'unprovisioned';
  return isAcceptedKey(presented, accepted) ? 'accepted' : 'refused';
}
