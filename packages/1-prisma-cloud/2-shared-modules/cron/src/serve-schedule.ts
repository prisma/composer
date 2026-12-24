import type { Deps, HydratedDeps, Params, RunnableServiceNode } from '@internal/core';
import { blindCast } from '@internal/foundation/casts';
import type { Handlers } from '@internal/service-rpc';
import { serve } from '@internal/service-rpc';
import type { TriggerContract } from './contract.ts';
import type { Schedule } from './schedule.ts';

/** What a job handler receives about the run it is making. */
export interface ScheduledRun {
  /**
   * The instant this run was due, the same in every attempt at it. For a run
   * triggered without one, for example by hand, the current time.
   */
  readonly scheduledAt: Date;
}

type ScheduleHandler<D> = (deps: D, run: ScheduledRun) => Promise<unknown>;

/**
 * Serves the runner: one handler per job id of `schedule`, checked by the
 * compiler. Each due time runs its handler once, however many schedulers
 * trigger it, and again only after a failure. That memory is lost when the
 * runner restarts and is not shared between its instances: a job that must
 * never run twice records its runs in its own database.
 */
export function serveSchedule<D extends Deps, P extends Params, Ids extends string>(
  service: RunnableServiceNode<D, P, { trigger: TriggerContract }>,
  _schedule: Schedule<Ids>,
  handlers: { [Id in Ids]: ScheduleHandler<HydratedDeps<D>> },
): (req: Request) => Promise<Response> {
  const byId = blindCast<
    Record<string, ScheduleHandler<unknown>>,
    "handlers is the exhaustive typed map keyed by the schedule's Ids; dispatch indexes it by the runtime jobId string"
  >(handlers);

  const slots = new SlotMemory();

  const triggerHandler = async (
    input: { jobId: string; scheduledAt?: string },
    deps: HydratedDeps<D>,
  ): Promise<{ ok: boolean }> => {
    const { jobId } = input;
    const handler = Object.hasOwn(byId, jobId) ? byId[jobId] : undefined;
    if (handler === undefined) {
      throw new Error(`serveSchedule(): no handler for job id "${jobId}" — not in the schedule.`);
    }
    if (input.scheduledAt === undefined) {
      await handler(deps, { scheduledAt: new Date() });
    } else {
      const scheduledAt = new Date(input.scheduledAt);
      await slots.runOnce(jobId, scheduledAt.getTime(), () => handler(deps, { scheduledAt }));
    }
    return { ok: true };
  };

  return serve(
    service,
    blindCast<
      Handlers<typeof service>,
      "Handlers<S> can't be verified against S while S stays an unresolved type parameter here (TS can't project a mapped type over an unfixed generic); triggerHandler above is hand-typed to triggerContract's exact input/output shape, and the exhaustiveness guarantee serveSchedule promises callers comes from this function's own `handlers` parameter type, not from this internal call"
    >({ trigger: { trigger: triggerHandler } }),
  );
}

/** Completed slots kept per job, so a job that runs every second can't push out a nightly job's. */
const COMPLETED_SLOTS_PER_JOB = 100;

class SlotMemory {
  private readonly byJob = new Map<
    string,
    { readonly running: Map<number, Promise<unknown>>; readonly completed: Set<number> }
  >();

  async runOnce(jobId: string, slot: number, run: () => Promise<unknown>): Promise<void> {
    let job = this.byJob.get(jobId);
    if (job === undefined) {
      job = { running: new Map(), completed: new Set() };
      this.byJob.set(jobId, job);
    }
    const { running, completed } = job;
    if (completed.has(slot)) return;

    const alreadyRunning = running.get(slot);
    if (alreadyRunning !== undefined) {
      await alreadyRunning;
      return;
    }

    const attempt = run();
    running.set(slot, attempt);
    try {
      await attempt;
      completed.add(slot);
      const [oldest] = completed;
      if (completed.size > COMPLETED_SLOTS_PER_JOB && oldest !== undefined) {
        completed.delete(oldest);
      }
    } finally {
      running.delete(slot);
    }
  }
}
