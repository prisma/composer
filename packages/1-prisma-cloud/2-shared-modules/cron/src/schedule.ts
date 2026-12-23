import { DAY_MS, parseTimeZone } from './time-zone.ts';

/** Once per calendar day, at a wall-clock time in a time zone. */
export interface DailyTime {
  /** 24-hour `HH:MM`, for example `'02:00'`. */
  readonly daily: string;
  /** An IANA time zone name such as `'America/Chicago'`, or `'UTC'`. */
  readonly timeZone: string;
}

/** One entry of the `jobs` list the scheduler receives. Plain JSON. */
export type ScheduledJob<Id extends string = string> =
  | { readonly jobId: Id; readonly every: string }
  | ({ readonly jobId: Id } & DailyTime);

export interface Schedule<Ids extends string> {
  readonly jobs: ReadonlyArray<ScheduledJob<Ids>>;
}

/**
 * Declares an app's jobs and when each one runs.
 *
 * - An interval (`'30s'`, `'5m'`, `'24h'`, `'2d'`) runs at every whole multiple
 *   of itself since 1970-01-01T00:00Z: `'5m'` at :00, :05, :10, `'24h'` at
 *   midnight UTC.
 * - `{ daily: '02:00', timeZone: 'America/Chicago' }` runs once per calendar
 *   day at that local time.
 *
 * Throws when an interval, time or time zone is not valid.
 */
export function defineSchedule<const S extends Record<string, string | DailyTime>>(
  spec: S,
): Schedule<keyof S & string> {
  return {
    jobs: Object.entries(spec).map(([jobId, when]) => {
      const job =
        typeof when === 'string'
          ? { jobId, every: when }
          : { jobId, daily: when.daily, timeZone: when.timeZone };
      try {
        parseTiming(job);
      } catch (err) {
        throw new Error(
          `defineSchedule(): job "${jobId}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return job;
    }),
  };
}

export type Timing =
  | { readonly kind: 'interval'; readonly ms: number }
  | { readonly kind: 'daily'; readonly msIntoDay: number; readonly timeZone: string };

export function parseTiming(job: ScheduledJob): Timing {
  return 'every' in job
    ? { kind: 'interval', ms: parseEvery(job.every) }
    : {
        kind: 'daily',
        msIntoDay: parseTimeOfDay(job.daily),
        timeZone: parseTimeZone(job.timeZone),
      };
}

const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: DAY_MS,
};

/** Keeps every slot inside the range a `Date` can hold. */
const MAX_INTERVAL_DAYS = 36_500;

export function parseEvery(every: string): number {
  const [, digits, unit] = /^(\d+)([smhd])$/.exec(every) ?? [];
  const ms = Number(digits) * (UNIT_MS[unit ?? ''] ?? Number.NaN);
  if (!(ms > 0 && ms <= MAX_INTERVAL_DAYS * DAY_MS)) {
    throw new Error(
      `${JSON.stringify(every)} is not a valid interval. Use a whole number above 0 followed by s, m, h or d, such as "30s", "5m" or "24h", up to "${MAX_INTERVAL_DAYS}d".`,
    );
  }
  return ms;
}

/** `'02:30'` as milliseconds after 00:00. */
export function parseTimeOfDay(daily: string): number {
  const [, hours, minutes] = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(daily) ?? [];
  if (hours === undefined || minutes === undefined) {
    throw new Error(
      `${JSON.stringify(daily)} is not a valid time for "daily". Use a 24-hour time written as HH:MM, from "00:00" to "23:59", such as "02:00".`,
    );
  }
  return Number(hours) * 3_600_000 + Number(minutes) * 60_000;
}
