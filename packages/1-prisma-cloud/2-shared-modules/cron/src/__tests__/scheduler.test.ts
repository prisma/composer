import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { type CronTime, defineSchedule } from '../schedule.ts';
import { cronScheduler, runScheduler } from '../scheduler.ts';
import { FakeClock } from './fake-clock.ts';

describe('cronScheduler()', () => {
  test('declares that it does not listen on its port', () => {
    expect(cronScheduler().listens).toBe(false);
  });
});

type Run = Parameters<Parameters<typeof runScheduler>[0]['call']>[0];

const at = (iso: string) => Date.parse(iso);

// Each simulated minute converts time zones; a week of them takes over 10 s on a slow CI machine.
const SIMULATION_TIMEOUT_MS = 60_000;

function start(clock: FakeClock, jobs: Record<string, string | CronTime>, runs: Run[]) {
  const process = clock.startProcess();
  runScheduler({
    ...process,
    jobs: defineSchedule(jobs).jobs,
    call: async (run) => {
      runs.push(run);
    },
  });
  return process;
}

describe('runScheduler()', () => {
  test('runs each job at its slots on the clock, not at intervals from its start', () => {
    const clock = new FakeClock(at('2026-12-23T10:03:20Z'));
    const runs: Run[] = [];
    start(
      clock,
      { refresh: '5m', report: { cron: '7 4 * * *', timeZone: 'America/Chicago' } },
      runs,
    );

    clock.advanceTo(at('2026-12-23T10:12:00Z'));

    expect(runs).toEqual([
      { jobId: 'refresh', scheduledAt: '2026-12-23T10:05:00.000Z' },
      { jobId: 'report', scheduledAt: '2026-12-23T10:07:00.000Z' },
      { jobId: 'refresh', scheduledAt: '2026-12-23T10:10:00.000Z' },
    ]);
  });

  test(
    'nightly jobs run exactly once a day when the scheduler is replaced every few hours',
    () => {
      const clock = new FakeClock(at('2026-03-05T15:10:00Z'));
      const runs: Run[] = [];
      const jobs = {
        cleanup: '24h',
        sendReminders: { cron: '0 2 * * *', timeZone: 'America/Chicago' },
      };

      // Seven days, across the clock change on 2026-03-08, with a new scheduler every 5 hours.
      let running = start(clock, jobs, runs);
      while (clock.now < at('2026-03-12T15:10:00Z')) {
        clock.advanceTo(clock.now + 5 * 3_600_000);
        running.stop();
        running = start(clock, jobs, runs);
      }

      const instantsOf = (jobId: string) =>
        runs.filter((run) => run.jobId === jobId).map((run) => run.scheduledAt.slice(0, 16));
      expect(instantsOf('cleanup')).toEqual([
        '2026-03-06T00:00',
        '2026-03-07T00:00',
        '2026-03-08T00:00',
        '2026-03-09T00:00',
        '2026-03-10T00:00',
        '2026-03-11T00:00',
        '2026-03-12T00:00',
      ]);
      expect(instantsOf('sendReminders')).toEqual([
        '2026-03-06T08:00',
        '2026-03-07T08:00',
        '2026-03-08T08:00',
        '2026-03-09T07:00',
        '2026-03-10T07:00',
        '2026-03-11T07:00',
        '2026-03-12T07:00',
      ]);
    },
    SIMULATION_TIMEOUT_MS,
  );

  test('a scheduler that starts exactly on a slot, or just after it, does not make that run', () => {
    for (const startedAt of ['2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.500Z']) {
      const clock = new FakeClock(at(startedAt));
      const runs: Run[] = [];
      start(clock, { cleanup: '24h' }, runs);

      clock.advanceTo(at('2026-12-24T00:00:00Z'));

      expect(runs).toEqual([{ jobId: 'cleanup', scheduledAt: '2026-12-24T00:00:00.000Z' }]);
    }
  });

  test('a run that fell due while the process was booting is made at once', () => {
    const clock = new FakeClock(at('2026-12-24T00:00:07Z'));
    const runs: Run[] = [];
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      runScheduler({
        ...clock.startProcess(),
        startedAt: at('2026-12-23T23:59:58Z'),
        jobs: defineSchedule({
          cleanup: '24h',
          archive: '2h',
          refresh: '2s',
          later: { cron: '1 0 * * *', timeZone: 'UTC' },
        }).jobs,
        call: async (run) => {
          runs.push(run);
        },
      });
      expect(log.mock.calls).toEqual([
        ['cron: scheduling cleanup, archive, refresh, later from 2026-12-23T23:59:58.000Z'],
        ['cron: job "cleanup" is next due at 2026-12-24T00:00:00.000Z'],
        ['cron: job "archive" is next due at 2026-12-24T00:00:00.000Z'],
        ['cron: job "refresh" is next due at 2026-12-24T00:00:06.000Z'],
        ['cron: job "later" is next due at 2026-12-24T00:01:00.000Z'],
      ]);
    } finally {
      log.mockRestore();
    }

    expect(runs).toEqual([
      { jobId: 'cleanup', scheduledAt: '2026-12-24T00:00:00.000Z' },
      { jobId: 'archive', scheduledAt: '2026-12-24T00:00:00.000Z' },
      { jobId: 'refresh', scheduledAt: '2026-12-24T00:00:06.000Z' },
    ]);
  });

  describe('the logged next due time is the run made next', () => {
    let log: ReturnType<typeof spyOn<typeof console, 'log'>>;
    beforeEach(() => {
      log = spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => {
      log.mockRestore();
    });
    const loggedNext = () => /due at (\S+)$/.exec(String(log.mock.lastCall?.[0]))?.[1];

    /** Starts an hourly job whose runs last until `answer()`. */
    function startHourly(clock: FakeClock, startedAt = clock.now) {
      const runs: string[] = [];
      let finish = () => {};
      runScheduler({
        ...clock.startProcess(),
        startedAt,
        jobs: [{ jobId: 'report', every: '1h' }],
        call: ({ scheduledAt }) => {
          runs.push(scheduledAt);
          return new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
      });
      const answer = async () => {
        finish();
        await Promise.resolve();
        await Promise.resolve();
      };
      return { runs, answer };
    }

    test('when the clock is set back while the process boots', () => {
      const clock = new FakeClock(at('2026-12-24T08:30:00Z'));
      const { runs } = startHourly(clock, at('2026-12-24T10:10:00Z'));
      expect(loggedNext()).toBe('2026-12-24T09:00:00.000Z');

      clock.advanceTo(at('2026-12-24T09:00:00Z'));
      expect(runs).toEqual(['2026-12-24T09:00:00.000Z']);
    });

    test('when the process is paused during a run', async () => {
      const clock = new FakeClock(at('2026-12-24T09:59:00Z'));
      const { runs, answer } = startHourly(clock);
      clock.advanceTo(at('2026-12-24T10:00:00Z'));

      clock.setWallClock(at('2026-12-24T12:20:00Z'));
      await answer();
      expect(loggedNext()).toBe('2026-12-24T12:00:00.000Z');

      clock.elapse(60_000);
      expect(runs.slice(1)).toEqual(['2026-12-24T12:00:00.000Z']);
    });

    test('when the clock is set back during a run', async () => {
      const clock = new FakeClock(at('2026-12-24T09:59:00Z'));
      const { runs, answer } = startHourly(clock);
      clock.advanceTo(at('2026-12-24T10:00:00Z'));

      clock.setWallClock(at('2026-12-24T09:58:00Z'));
      await answer();
      expect(loggedNext()).toBe('2026-12-24T11:00:00.000Z');

      clock.advanceTo(at('2026-12-24T11:00:00Z'));
      expect(runs.slice(1)).toEqual(['2026-12-24T11:00:00.000Z']);
    });

    test('when the clock was a day ahead and is corrected during a run', async () => {
      const clock = new FakeClock(at('2026-12-24T09:59:00Z'));
      const { runs, answer } = startHourly(clock);
      clock.advanceTo(at('2026-12-24T10:00:00Z'));

      clock.setWallClock(at('2026-12-23T08:30:00Z'));
      await answer();
      expect(loggedNext()).toBe('2026-12-23T09:00:00.000Z');

      clock.advanceTo(at('2026-12-23T09:00:00Z'));
      expect(runs.slice(1)).toEqual(['2026-12-23T09:00:00.000Z']);
    });
  });

  test('a timer that fires early does not run the job early, or twice', () => {
    const clock = new FakeClock(at('2026-12-23T10:04:30Z'));
    const runs: Run[] = [];
    start(clock, { refresh: '5m' }, runs);

    clock.advanceTo(at('2026-12-23T10:04:59.990Z'));
    clock.fireTimersEarly();
    expect(runs).toEqual([]);

    clock.advanceTo(at('2026-12-23T10:06:00Z'));
    expect(runs).toEqual([{ jobId: 'refresh', scheduledAt: '2026-12-23T10:05:00.000Z' }]);
  });

  test('after a pause it makes the latest due run once and skips the older ones', () => {
    const clock = new FakeClock(at('2026-12-23T10:03:00Z'));
    const runs: Run[] = [];
    start(clock, { refresh: '5m' }, runs);

    clock.pauseUntil(at('2026-12-23T13:21:00Z'));
    expect(runs).toEqual([{ jobId: 'refresh', scheduledAt: '2026-12-23T13:20:00.000Z' }]);

    clock.advanceTo(at('2026-12-23T13:25:00Z'));
    expect(runs.slice(1)).toEqual([{ jobId: 'refresh', scheduledAt: '2026-12-23T13:25:00.000Z' }]);
  });

  test("an interval longer than setTimeout's limit runs once, at its slot", () => {
    const interval = 30 * 86_400_000;
    const slot = Math.ceil(at('2026-12-23T00:00:00Z') / interval) * interval;
    const clock = new FakeClock(slot - interval + 1);
    const runs: Run[] = [];
    start(clock, { archive: '30d' }, runs);

    clock.advanceTo(slot - 1);
    expect(runs).toEqual([]);
    clock.advanceTo(slot + 1);

    expect(runs).toEqual([{ jobId: 'archive', scheduledAt: new Date(slot).toISOString() }]);
    expect(Math.max(...clock.waits)).toBeLessThanOrEqual(60_000);
  });

  test('a clock that is set forward while waiting is noticed within a minute', () => {
    const clock = new FakeClock(at('2026-12-23T10:00:00Z'));
    const runs: Run[] = [];
    start(clock, { cleanup: '24h' }, runs);

    clock.setWallClock(at('2026-12-23T23:59:30Z'));
    clock.elapse(60_000);

    expect(runs).toEqual([{ jobId: 'cleanup', scheduledAt: '2026-12-24T00:00:00.000Z' }]);
  });

  test('a clock that was ahead at the start and is set back does not lose the next run', () => {
    const clock = new FakeClock(at('2026-12-24T00:10:00Z'));
    const runs: Run[] = [];
    start(clock, { cleanup: '24h' }, runs);

    clock.setWallClock(at('2026-12-23T23:50:00Z'));
    clock.advanceTo(at('2026-12-24T00:20:00Z'));

    expect(runs).toEqual([{ jobId: 'cleanup', scheduledAt: '2026-12-24T00:00:00.000Z' }]);
  });

  test('a clock that is set back just after a run does not repeat the run', () => {
    const clock = new FakeClock(at('2026-12-23T23:59:50Z'));
    const runs: Run[] = [];
    start(clock, { cleanup: '24h' }, runs);
    clock.advanceTo(at('2026-12-24T00:00:00Z'));

    clock.setWallClock(at('2026-12-23T23:58:00Z'));
    clock.advanceTo(at('2026-12-24T00:05:00Z'));

    expect(runs).toHaveLength(1);
  });

  test('the log says when each job is due, that it ran, and when it is due next', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const clock = new FakeClock(at('2026-12-24T07:58:00Z'));
      const runs: Run[] = [];
      start(
        clock,
        { report: { cron: '0 2 * * *', timeZone: 'America/Chicago' }, cleanup: '24h' },
        runs,
      );
      expect(log.mock.calls.slice(1)).toEqual([
        [
          'cron: job "report" is next due at 2026-12-24T08:00:00.000Z (2026-12-24 02:00 in America/Chicago)',
        ],
        ['cron: job "cleanup" is next due at 2026-12-25T00:00:00.000Z'],
      ]);

      clock.advanceTo(at('2026-12-24T08:01:00Z'));
      await Promise.resolve();

      expect(runs).toEqual([{ jobId: 'report', scheduledAt: '2026-12-24T08:00:00.000Z' }]);
      expect(log.mock.calls.slice(3)).toEqual([
        [
          'cron: job "report" due at 2026-12-24T08:00:00.000Z (2026-12-24 02:00 in America/Chicago) ran, next due at 2026-12-25T08:00:00.000Z (2026-12-25 02:00 in America/Chicago)',
        ],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  test('a failed call is logged, and later slots still run', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const clock = new FakeClock(at('2026-12-23T10:00:00Z'));
      const calls: string[] = [];
      runScheduler({
        ...clock.startProcess(),
        jobs: [{ jobId: 'tick', every: '1s' }],
        call: async ({ scheduledAt }) => {
          calls.push(scheduledAt);
          if (calls.length === 1) throw new Error('boom');
        },
      });

      clock.advanceTo(at('2026-12-23T10:00:02Z'));
      await Promise.resolve();

      expect(calls).toHaveLength(2);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.[0]).toBe(
        'cron: job "tick" due at 2026-12-23T10:00:01.000Z failed, next due at 2026-12-23T10:00:03.000Z',
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('uses the real clock and timers by default', async () => {
    const run = await new Promise<Run>((resolve) => {
      runScheduler({ jobs: [{ jobId: 'tick', every: '1s' }], call: async (r) => resolve(r) });
    });

    const late = Date.now() - Date.parse(run.scheduledAt);
    expect(run.scheduledAt).toEndWith('.000Z');
    expect(late).toBeGreaterThanOrEqual(0);
    expect(late).toBeLessThan(1_000);
  });
});

describe('cronScheduler() deploy wrapper', () => {
  // The deploy bootstrap does `import main from <build.module>; main.run(...)`,
  // so build.module must resolve to a module whose DEFAULT is the runnable
  // node — not the package barrel (named exports only), which would make
  // main.run undefined at boot.
  test('build.module targets scheduler-service, whose default export is runnable', async () => {
    const nodeDef = cronScheduler();
    expect(nodeDef.build.module).toMatch(/scheduler-service\.mjs$/);

    const wrapper = await import('../exports/scheduler-service.ts');
    expect(typeof wrapper.default.run).toBe('function');
    expect(typeof wrapper.default.load).toBe('function');
    expect(typeof wrapper.default.input).toBe('function');
  });

  test('the scheduler declares the jobs input schema — the schedule arrives as a provision-time binding (ADR-0042)', () => {
    const nodeDef = cronScheduler();
    expect(nodeDef.inputSchema).toBeDefined();
    const validate = nodeDef.inputSchema['~standard'].validate;
    const jobs = [
      { jobId: 'tick', every: '2s' },
      { jobId: 'report', cron: '0 2 * * *', timeZone: 'America/Chicago' },
    ];
    expect(validate({ jobs })).toEqual({ value: { jobs } });
    const rejected = validate({ jobs: [{ jobId: 'tick' }] });
    expect(
      'issues' in (rejected as object) && (rejected as { issues: unknown }).issues,
    ).toBeTruthy();
  });
});
