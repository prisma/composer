/// <reference types="bun" />
/**
 * Proof of firing (testing.md § Integration): the real pipeline end to end —
 * defineSchedule -> runScheduler -> the trigger contract over real HTTP ->
 * serveSchedule's jobId dispatch -> the worker. Boots the REAL runner entry
 * (`dist/runner/server.mjs`, unmodified) via `bootstrapService` against a fake
 * worker on a loopback `Bun.serve`, then drives two `runScheduler`s, as while a
 * deploy replaces the scheduler, over real trigger clients pointed at the booted runner. The clock
 * and timers are fakes, never real time. Run via `bun test`.
 */
import { describe, expect, test } from 'bun:test';
import { makeClient } from '@prisma/composer/service-rpc';
import { runScheduler, triggerContract } from '@prisma/composer-prisma-cloud/cron';
import { bootstrapService } from '@prisma/composer-prisma-cloud/testing';
import runnerService, { schedule } from '../src/runner/service.ts';
import { createFakeWorker } from '../testing/fake.ts';

const RUNNER_PORT = 4502;

describe('cron pipeline: schedule -> runScheduler -> trigger over HTTP -> serveSchedule -> worker', () => {
  test('two schedulers reach the matching worker method once per slot, through the real runner entry', async () => {
    const fakeWorker = createFakeWorker();
    const worker = Bun.serve({ port: 0, fetch: fakeWorker.fetch });

    const runner = await bootstrapService(runnerService, {
      service: { port: RUNNER_PORT },
      inputs: { worker: { url: worker.url.href } },
    });

    let now = Date.parse('2026-12-23T07:59:59.000Z');
    let timers: Array<{ at: number; fn: () => void }> = [];
    let calls: Promise<unknown>[] = [];
    const advanceTo = async (iso: string) => {
      now = Date.parse(iso);
      const due = timers.filter((timer) => timer.at <= now);
      timers = timers.filter((timer) => timer.at > now);
      for (const timer of due) timer.fn();
      await Promise.all(calls);
      const count = calls.length;
      calls = [];
      return count;
    };

    for (let i = 0; i < 2; i += 1) {
      const client = makeClient(triggerContract, runner.url);
      runScheduler({
        jobs: schedule.jobs,
        call: (run) => {
          const call = client.trigger(run);
          calls.push(call);
          return call;
        },
        now: () => now,
        setTimer: (fn, ms) => {
          timers.push({ at: now + ms, fn });
        },
      });
    }

    // 08:00:00Z is 02:00 in Chicago, and a slot of every other job too.
    expect(await advanceTo('2026-12-23T08:00:00.000Z')).toBe(8);
    expect([...fakeWorker.calls].sort()).toEqual([
      'deleteOldSessions 2026-12-23T08:00:00.000Z',
      'refreshMrr',
      'tick', // the tick job
      'tick', // the heartbeat job
    ]);

    expect(await advanceTo('2026-12-23T08:00:02.000Z')).toBe(2);
    expect(fakeWorker.calls.slice(4)).toEqual(['tick']);
  });
});
