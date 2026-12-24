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
    `${JSON.stringify(timeZone)} is not a valid "timeZone". Use an "Area/City" name such as "America/Chicago" or "Asia/Kolkata", or "UTC".`,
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

export const DAY_MS = 86_400_000;

/** The UTC offsets around a calendar day, and the clock change between them if there is one. */
export interface DayOffsets {
  readonly before: number;
  readonly after: number;
  /** The first instant with the offset `after`. */
  readonly changesAt: number;
}

/** `date` is 00:00 of a calendar day, encoded as in `toWallClock`. */
export function offsetsAround(date: number, timeZone: string): DayOffsets {
  const offsetAt = (instant: number) => toWallClock(instant, timeZone) - instant;
  // No zone is a day away from UTC, so these two lie outside the calendar day.
  let earlier = date - DAY_MS;
  let later = date + 2 * DAY_MS;
  const before = offsetAt(earlier);
  const after = offsetAt(later);
  if (before !== after) {
    while (later - earlier > 1_000) {
      const middle = earlier + Math.floor((later - earlier) / 2_000) * 1_000;
      if (offsetAt(middle) === before) earlier = middle;
      else later = middle;
    }
  }
  return { before, after, changesAt: later };
}
