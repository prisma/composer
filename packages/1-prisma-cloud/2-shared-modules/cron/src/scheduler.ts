/**
 * The reusable scheduler node and its firing logic. `cronScheduler` builds a
 * `compute()` whose one input is the `jobs` schedule (bound at provision by
 * `cron()`, ADR-0042) and whose only dependency is the `trigger` endpoint;
 * nothing else about it varies per app. `runScheduler` is the injectable firing
 * loop the entrypoint (and its tests) drive.
 */
import node from '@internal/node';
import { compute } from '@internal/prisma-cloud';
import { rpc } from '@internal/service-rpc';
import { type } from 'arktype';
import { triggerContract } from './contract.ts';
import type { ScheduledJob } from './schedule.ts';
import { latestSlot, nextSlot } from './slots.ts';
import { toWallClock } from './time-zone.ts';

const cronInputSchema = type({
  jobs: type({ jobId: 'string', every: 'string' })
    .or({ jobId: 'string', cron: 'string', timeZone: 'string' })
    .array(),
});

/**
 * The always-on scheduler service. It receives no requests, so it does not
 * listen on its port (`listens: false`). Job-agnostic: the schedule arrives as the
 * `jobs` key of the input binding `cron()` supplies at provision, and the
 * entrypoint reads it back through `input()`.
 */
export function cronScheduler() {
  return compute({
    name: 'scheduler',
    deps: { trigger: rpc(triggerContract) },
    listens: false,
    input: cronInputSchema,
    build: node({
      module: new URL('./scheduler-service.mjs', import.meta.url).href,
      entry: './scheduler-entrypoint.mjs',
    }),
  });
}

/**
 * A slot is a clock time and a wait is elapsed time, so check the clock at least
 * this often. Also keeps waits under `setTimeout`'s limit.
 */
const MAX_WAIT_MS = 60_000;

/** The slot in UTC, and for a cron expression also as its time zone's clock shows it. */
function describeSlot(job: ScheduledJob, slot: number): string {
  const utc = new Date(slot).toISOString();
  if (!('timeZone' in job) || job.timeZone === 'UTC') return utc;
  const local = new Date(toWallClock(slot, job.timeZone)).toISOString().slice(0, 16);
  return `${utc} (${local.replace('T', ' ')} in ${job.timeZone})`;
}

/**
 * Calls `call` each time a job is due after `startedAt`, an instant that defaults
 * to now. After a pause it makes the latest due run and skips the older ones.
 * Logs how each `call` ended and never throws a rejection. `now` and `setTimer`
 * (a one-shot timer) default to the real clock; tests inject fakes.
 */
export function runScheduler(opts: {
  jobs: ReadonlyArray<ScheduledJob>;
  call: (run: { jobId: string; scheduledAt: string }) => Promise<unknown>;
  startedAt?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => void;
}): void {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));

  const startedAt = opts.startedAt ?? now();
  console.log(
    `cron: scheduling ${opts.jobs.map((job) => job.jobId).join(', ')} from ${new Date(startedAt).toISOString()}`,
  );

  for (const job of opts.jobs) {
    let handledUntil = startedAt;
    let lastRun: number | undefined;

    /** The run `check` makes next, as the clock stands now. */
    const nextRun = () => {
      const instant = now();
      const handled = Math.min(handledUntil, instant);
      const due = Math.max(nextSlot(job, handled), latestSlot(job, instant));
      return describeSlot(job, due === lastRun ? nextSlot(job, due) : due);
    };

    const run = async (slot: number) => {
      const name = `job "${job.jobId}" due at ${describeSlot(job, slot)}`;
      try {
        await opts.call({ jobId: job.jobId, scheduledAt: new Date(slot).toISOString() });
      } catch (err) {
        console.error(`cron: ${name} failed, next due at ${nextRun()}`, err);
        return;
      }
      console.log(`cron: ${name} ran, next due at ${nextRun()}`);
    };

    const check = () => {
      const instant = now();
      // When the clock is set back, slots after the corrected time are due again.
      handledUntil = Math.min(handledUntil, instant);
      const due = latestSlot(job, instant);
      setTimer(check, Math.min(nextSlot(job, instant) - instant, MAX_WAIT_MS));
      if (due > handledUntil) {
        handledUntil = due;
        if (due !== lastRun) {
          lastRun = due;
          void run(due);
        }
      }
    };

    console.log(`cron: job "${job.jobId}" is next due at ${nextRun()}`);
    check();
  }
}
