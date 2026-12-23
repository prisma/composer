const formats = new Map<string, Intl.DateTimeFormat>();

function formatFor(timeZone: string): Intl.DateTimeFormat {
  let format = formats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(timeZone, format);
  }
  return format;
}

/**
 * Accepts `Area/City` names and `'UTC'` only. Runtimes disagree about the rest:
 * Node takes `'PST'`, which Bun, where the scheduler runs, refuses.
 */
export function parseTimeZone(timeZone: string): string {
  if (typeof timeZone === 'string' && (timeZone === 'UTC' || timeZone.includes('/'))) {
    try {
      formatFor(timeZone);
      return timeZone;
    } catch {
      // Reported below, like any other name that is not a time zone.
    }
  }
  throw new Error(
    `${JSON.stringify(timeZone)} is not a valid "timeZone". Use an IANA name such as "America/Chicago" or "Asia/Kolkata", or "UTC".`,
  );
}

/**
 * What a clock on the wall in `timeZone` shows at `instant`, encoded as the UTC
 * instant whose UTC fields read the same.
 */
export function toWallClock(instant: number, timeZone: string): number {
  const fields: Record<string, number> = {};
  for (const { type, value } of formatFor(timeZone).formatToParts(instant)) {
    fields[type] = Number(value);
  }
  const { year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0 } = fields;
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

const DAY_MS = 86_400_000;

/**
 * The instant at which a clock in `timeZone` shows `wallClock` (encoded as in
 * `toWallClock`). A time that happens twice resolves to the first; a time that
 * is skipped resolves to one later by the length of the gap. Same as Temporal's
 * `compatible` disambiguation.
 */
export function fromWallClock(wallClock: number, timeZone: string): number {
  const offsetAt = (instant: number) => toWallClock(instant, timeZone) - instant;
  // A day either way is on the far side of any clock change that affects wallClock.
  const withOffsetBefore = wallClock - offsetAt(wallClock - DAY_MS);
  const withOffsetAfter = wallClock - offsetAt(wallClock + DAY_MS);

  const exists = (instant: number) => toWallClock(instant, timeZone) === wallClock;
  if (exists(withOffsetBefore)) return withOffsetBefore;
  if (exists(withOffsetAfter)) return withOffsetAfter;
  return withOffsetBefore;
}
