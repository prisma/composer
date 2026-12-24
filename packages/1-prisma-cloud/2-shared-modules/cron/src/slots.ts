import type { CronExpression } from './cron-expression.ts';
import { parseTiming, type ScheduledJob } from './schedule.ts';
import { DAY_MS, offsetsAround, toWallClock } from './time-zone.ts';

interface CronTiming {
  readonly expression: CronExpression;
  readonly timeZone: string;
}

/** The first slot (an instant at which the job is due) strictly after `instant`. */
export function nextSlot(job: ScheduledJob, instant: number): number {
  const timing = parseTiming(job);
  if (timing.kind === 'interval') return (Math.floor(instant / timing.ms) + 1) * timing.ms;

  // A clock change near midnight can put slots of neighbouring dates out of order, so look at three together.
  for (let date = localDate(instant, timing) - DAY_MS; ; date += DAY_MS) {
    const later = slotsOnThree(date, timing).filter((slot) => slot > instant);
    if (later.length > 0) return Math.min(...later);
  }
}

/** The last slot at or before `instant`. */
export function latestSlot(job: ScheduledJob, instant: number): number {
  const timing = parseTiming(job);
  if (timing.kind === 'interval') return Math.floor(instant / timing.ms) * timing.ms;

  for (let date = localDate(instant, timing) - DAY_MS; ; date -= DAY_MS) {
    const past = slotsOnThree(date, timing).filter((slot) => slot <= instant);
    if (past.length > 0) return Math.max(...past);
  }
}

function slotsOnThree(date: number, timing: CronTiming): number[] {
  return [date, date + DAY_MS, date + 2 * DAY_MS].flatMap((day) => slotsOn(day, timing));
}

function localDate(instant: number, { timeZone }: CronTiming): number {
  return Math.floor(toWallClock(instant, timeZone) / DAY_MS) * DAY_MS;
}

/**
 * When the clocks change, an expression that allows every hour follows elapsed
 * time: nothing for a skipped time, and both passes of a repeated one. Any other
 * names fixed times: a skipped one runs later by the gap, a repeated one at the
 * first pass.
 */
function slotsOn(date: number, { expression, timeZone }: CronTiming): number[] {
  if (!expression.includesDate(date)) return [];
  const { before, after, changesAt } = offsetsAround(date, timeZone);
  if (before === after) return expression.timesOfDay.map((time) => date + time - before);

  return expression.timesOfDay.flatMap((time) => {
    const early = date + time - before;
    const late = date + time - after;
    const passes = [...(early < changesAt ? [early] : []), ...(late >= changesAt ? [late] : [])];
    return expression.everyHour ? passes : [passes[0] ?? early];
  });
}
