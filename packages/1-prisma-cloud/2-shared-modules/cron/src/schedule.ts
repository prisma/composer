import { type CronExpression, parseCronExpression } from './cron-expression.ts';
import { DAY_MS, parseTimeZone } from './time-zone.ts';

/** At the times of a cron expression, in a time zone. */
export interface CronTime {
  /** Five fields: minute, hour, day of month, month, day of week. `'0 2 * * *'` is 02:00 every day. */
  readonly cron: string;
  /** An `Area/City` time zone name such as `'America/Chicago'`, or `'UTC'`. */
  readonly timeZone: string;
}

/** One entry of the `jobs` list the scheduler receives. Plain JSON. */
export type ScheduledJob<Id extends string = string> =
  | { readonly jobId: Id; readonly every: string }
  | ({ readonly jobId: Id } & CronTime);

export interface Schedule<Ids extends string> {
  readonly jobs: ReadonlyArray<ScheduledJob<Ids>>;
}

/**
 * Declares an app's jobs and when each one runs.
 *
 * - An interval (`'30s'`, `'5m'`, `'24h'`, `'2d'`) runs at every whole multiple
 *   of itself since 1970-01-01T00:00Z: `'5m'` at :00, :05, :10, `'24h'` at
 *   midnight UTC.
 * - `{ cron: '0 2 * * *', timeZone: 'America/Chicago' }` runs at the times of a
 *   five-field cron expression, here 02:00 every day in Chicago.
 *
 * Throws when an interval, expression or time zone is not valid.
 */
export function defineSchedule<const S extends Record<string, string | CronTime>>(
  spec: S,
): Schedule<keyof S & string> {
  return {
    jobs: Object.entries(spec).map(([jobId, when]) => {
      const job =
        typeof when === 'string'
          ? { jobId, every: when }
          : { jobId, cron: when.cron, timeZone: when.timeZone };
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
  | { readonly kind: 'cron'; readonly expression: CronExpression; readonly timeZone: string };

export function parseTiming(job: ScheduledJob): Timing {
  return 'every' in job
    ? { kind: 'interval', ms: parseEvery(job.every) }
    : {
        kind: 'cron',
        expression: parseCronExpression(job.cron),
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
      `${JSON.stringify(every)} is not a valid interval. Use a whole number above 0 followed by s, m, h or d, such as "30s", "5m" or "24h", up to "${MAX_INTERVAL_DAYS}d". For a time of day, use { cron: "0 2 * * *", timeZone: "America/Chicago" }.`,
    );
  }
  return ms;
}
