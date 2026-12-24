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
 * to now. After a pause it makes the latest due run and skips the older ones. A
 * rejected `call` is logged, never thrown. The log says when each job is due next. `now` and `setTimer` (a one-shot
 * timer) default to the real clock; tests inject fakes.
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

  const run = async (job: ScheduledJob, slot: number) => {
    const { jobId } = job;
    const next = () => `next due at ${describeSlot(job, nextSlot(job, Math.max(slot, now())))}`;
    try {
      await opts.call({ jobId, scheduledAt: new Date(slot).toISOString() });
      console.log(`cron: job "${jobId}" due at ${describeSlot(job, slot)} ran, ${next()}`);
    } catch (err) {
      console.error(
        `cron: job "${jobId}" due at ${describeSlot(job, slot)} failed, ${next()}`,
        err,
      );
    }
  };

  for (const job of opts.jobs) {
    let handledUntil = startedAt;
    let lastRun: number | undefined;

    const firstRun = Math.max(nextSlot(job, startedAt), latestSlot(job, now()));
    console.log(`cron: job "${job.jobId}" is next due at ${describeSlot(job, firstRun)}`);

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
          void run(job, due);
        }
      }
    };

    check();
  }
}
