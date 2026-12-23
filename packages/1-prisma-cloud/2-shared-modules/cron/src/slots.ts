/**
 * When each job is due. A slot is an instant, in milliseconds since the Unix
 * epoch, computed from the job and the clock alone, so every scheduler of an
 * app computes the same slots.
 */
import { parseTiming, type ScheduledJob } from './schedule.ts';
import { fromWallClock, toWallClock } from './time-zone.ts';

const DAY_MS = 86_400_000;

/** The first slot strictly after `instant`. */
export function nextSlot(job: ScheduledJob, instant: number): number {
  const timing = parseTiming(job);
  return timing.kind === 'interval'
    ? (Math.floor(instant / timing.ms) + 1) * timing.ms
    : Math.min(...dailySlotsAround(timing, instant).filter((slot) => slot > instant));
}

/** The last slot at or before `instant`. */
export function latestSlot(job: ScheduledJob, instant: number): number {
  const timing = parseTiming(job);
  return timing.kind === 'interval'
    ? Math.floor(instant / timing.ms) * timing.ms
    : Math.max(...dailySlotsAround(timing, instant).filter((slot) => slot <= instant));
}

/**
 * One slot per local date. Two days either way, because a clock change near
 * midnight can move a slot onto the neighbouring date.
 */
function dailySlotsAround(
  { msIntoDay, timeZone }: { msIntoDay: number; timeZone: string },
  instant: number,
): number[] {
  const today = Math.floor(toWallClock(instant, timeZone) / DAY_MS) * DAY_MS;
  return [-2, -1, 0, 1, 2].map((days) =>
    fromWallClock(today + days * DAY_MS + msIntoDay, timeZone),
  );
}
