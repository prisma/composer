import { describe, expect, spyOn, test } from 'bun:test';
import type { DependencyEnd, RunnableServiceNode } from '@internal/core';
import { dependency, service } from '@internal/core';
import { makeClient } from '@internal/service-rpc';
import { triggerContract } from '../contract.ts';
import { defineSchedule } from '../schedule.ts';
import { runScheduler } from '../scheduler.ts';
import { serveSchedule } from '../serve-schedule.ts';
import { FakeClock } from './fake-clock.ts';

interface FakeDeps {
  readonly calls: string[];
}

/**
 * A fake RunnableServiceNode exposing triggerContract — stands in for
 * cronScheduler-callable's runner node. `target` hydrates through a real
 * DependencyEnd (not an override cast), so `load()`'s return is a genuine
 * `Loaded<D, P>`, matching production shape.
 */
function fakeRunnerService(load: () => FakeDeps) {
  const target: DependencyEnd<FakeDeps> = dependency({
    name: 'target',
    type: 'fake/target',
    connection: { params: {}, hydrate: load },
  });
  const node = service({
    name: 'runner',
    extension: 'test/pack',
    type: 'fake/runner-test',
    inputs: { target },
    params: {},
    build: {
      extension: '@fake/adapter',
      type: 'fake',
      module: 'file:///test/service.ts',
      entry: 'x',
    },
    expose: { trigger: triggerContract },
  });

  return {
    ...node,
    run: (_address: string, boot: () => Promise<unknown>) => boot(),
    load: () => ({ target: load() }),
  } as unknown as RunnableServiceNode<
    typeof node.inputs,
    typeof node.params,
    { trigger: typeof triggerContract }
  >;
}

const schedule = defineSchedule({ tick: '2s', mrr: '5s' });

function triggerRequest(jobId: string, scheduledAt?: string): Request {
  return new Request('http://cron.internal/rpc/trigger', {
    method: 'POST',
    // No idempotency key: a hand-built request without one is served normally
    // (it has opted out of dedup). Production calls go through makeClient,
    // which mints a key and gets dedup; this exercises the keyless path.
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jobId, scheduledAt }),
  });
}

describe('serveSchedule()', () => {
  test('POST /rpc/trigger with a scheduled jobId reaches only that handler, with the loaded deps', async () => {
    const runnerService = fakeRunnerService(() => ({ calls: [] }));
    const tickCalls: FakeDeps[] = [];
    const mrrCalls: FakeDeps[] = [];
    const handler = serveSchedule(runnerService, schedule, {
      tick: async (deps) => {
        tickCalls.push(deps.target);
      },
      mrr: async (deps) => {
        mrrCalls.push(deps.target);
      },
    });

    const res = await handler(triggerRequest('tick'));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
    expect(tickCalls).toHaveLength(1);
    expect(mrrCalls).toHaveLength(0);
  });

  test('calls service.load() exactly once, regardless of request count', async () => {
    let loadCalls = 0;
    const runnerService = fakeRunnerService(() => {
      loadCalls += 1;
      return { calls: [] };
    });
    const handler = serveSchedule(runnerService, schedule, {
      tick: async () => undefined,
      mrr: async () => undefined,
    });

    await handler(triggerRequest('tick'));
    await handler(triggerRequest('mrr'));

    expect(loadCalls).toBe(1);
  });

  test('an unknown jobId gets the same error-status contract serve() gives a failing handler', async () => {
    const runnerService = fakeRunnerService(() => ({ calls: [] }));
    const handler = serveSchedule(runnerService, schedule, {
      tick: async () => undefined,
      mrr: async () => undefined,
    });

    const res = await handler(triggerRequest('doesNotExist'));

    expect(res.status).toBe(500);
  });

  test('a handler gets the slot the run is for', async () => {
    const seen: Date[] = [];
    const handler = serveSchedule(
      fakeRunnerService(() => ({ calls: [] })),
      schedule,
      {
        tick: async (_deps, { scheduledAt }) => seen.push(scheduledAt),
        mrr: async () => undefined,
      },
    );

    await handler(triggerRequest('tick', '2026-12-23T08:00:00.000Z'));

    expect(seen).toEqual([new Date('2026-12-23T08:00:00.000Z')]);
  });

  test('a trigger without a slot always runs, and its handler gets the current time', async () => {
    const seen: number[] = [];
    const handler = serveSchedule(
      fakeRunnerService(() => ({ calls: [] })),
      schedule,
      {
        tick: async (_deps, { scheduledAt }) => seen.push(scheduledAt.getTime()),
        mrr: async () => undefined,
      },
    );

    const before = Date.now();
    await Promise.all([handler(triggerRequest('tick')), handler(triggerRequest('tick'))]);

    expect(seen).toHaveLength(2);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(before);
    expect(Math.max(...seen)).toBeLessThanOrEqual(Date.now());
  });

  test.each(['yesterday', '2026-12-23T25:00:00Z', '2026-W52-3', '20261223T080000Z'])(
    'a trigger whose slot is %p is refused',
    async (scheduledAt) => {
      let runs = 0;
      const handler = serveSchedule(
        fakeRunnerService(() => ({ calls: [] })),
        schedule,
        {
          tick: async () => {
            runs += 1;
          },
          mrr: async () => undefined,
        },
      );

      expect((await handler(triggerRequest('tick', scheduledAt))).status).toBe(400);
      expect(runs).toBe(0);
    },
  );
});

describe('one run per slot', () => {
  const SLOT = '2026-12-23T08:00:00.000Z';

  test('a second trigger during the run waits for it, and one after it returns ok without running', async () => {
    const release = Promise.withResolvers<void>();
    let runs = 0;
    const handler = serveSchedule(
      fakeRunnerService(() => ({ calls: [] })),
      schedule,
      {
        tick: async () => {
          runs += 1;
          await release.promise;
        },
        mrr: async () => undefined,
      },
    );

    const first = handler(triggerRequest('tick', SLOT));
    let secondAnswered = false;
    const second = handler(triggerRequest('tick', SLOT)).then((res) => {
      secondAnswered = true;
      return res;
    });
    await Bun.sleep(20);
    expect(secondAnswered).toBe(false);

    release.resolve();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect((await handler(triggerRequest('tick', SLOT))).status).toBe(200);
    expect(runs).toBe(1);
  });

  test('other slots and other jobs run', async () => {
    const runs: string[] = [];
    const handler = serveSchedule(
      fakeRunnerService(() => ({ calls: [] })),
      schedule,
      { tick: async () => runs.push('tick'), mrr: async () => runs.push('mrr') },
    );

    await handler(triggerRequest('tick', SLOT));
    await handler(triggerRequest('tick', '2026-12-23T08:00:02.000Z'));
    await handler(triggerRequest('mrr', SLOT));

    expect(runs).toEqual(['tick', 'tick', 'mrr']);
  });

  test('a failure is given to every waiting trigger, and the next attempt runs again', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      let runs = 0;
      const handler = serveSchedule(
        fakeRunnerService(() => ({ calls: [] })),
        schedule,
        {
          tick: async () => {
            runs += 1;
            await Bun.sleep(5);
            if (runs === 1) throw new Error('boom');
          },
          mrr: async () => undefined,
        },
      );

      const [a, b] = await Promise.all([
        handler(triggerRequest('tick', SLOT)),
        handler(triggerRequest('tick', SLOT)),
      ]);
      expect([a.status, b.status, runs]).toEqual([500, 500, 1]);

      expect((await handler(triggerRequest('tick', SLOT))).status).toBe(200);
      expect(runs).toBe(2);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("remembers 100 slots per job, and a frequent job does not push out another job's slot", async () => {
    const runs = { tick: 0, mrr: 0 };
    const handler = serveSchedule(
      fakeRunnerService(() => ({ calls: [] })),
      schedule,
      {
        tick: async () => {
          runs.tick += 1;
        },
        mrr: async () => {
          runs.mrr += 1;
        },
      },
    );
    const slot = (n: number) => new Date(Date.parse(SLOT) + n * 2_000).toISOString();

    await handler(triggerRequest('mrr', SLOT));
    for (let n = 0; n <= 100; n += 1) await handler(triggerRequest('tick', slot(n)));
    expect(runs.tick).toBe(101);

    await handler(triggerRequest('tick', slot(1)));
    expect(runs.tick).toBe(101);
    await handler(triggerRequest('tick', slot(0)));
    expect(runs.tick).toBe(102);
    await handler(triggerRequest('mrr', SLOT));
    expect(runs.mrr).toBe(1);
  });
});

describe('two schedulers, one runner, over HTTP', () => {
  test('each slot runs its handler once, and a failed run is retried', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const attempts: string[] = [];
    const succeeded: string[] = [];
    const runner = Bun.serve({
      port: 0,
      fetch: serveSchedule(
        fakeRunnerService(() => ({ calls: [] })),
        schedule,
        {
          tick: async (_deps, { scheduledAt }) => {
            const isFirstAttempt = attempts.length === 0;
            attempts.push(scheduledAt.toISOString());
            await Bun.sleep(5);
            if (isFirstAttempt) throw new Error('boom');
            succeeded.push(scheduledAt.toISOString());
          },
          mrr: async () => undefined,
        },
      ),
    });
    try {
      const clock = new FakeClock(Date.parse('2026-12-23T08:00:01.000Z'));
      const calls: Promise<unknown>[] = [];
      for (let i = 0; i < 2; i += 1) {
        const client = makeClient(triggerContract, runner.url.href);
        runScheduler({
          ...clock.startProcess(),
          jobs: [{ jobId: 'tick', every: '2s' }],
          call: (run) => {
            const call = client.trigger(run);
            calls.push(call);
            return call;
          },
        });
      }

      clock.advanceTo(Date.parse('2026-12-23T08:00:06.000Z'));
      expect(calls).toHaveLength(6);
      await Promise.all(calls);

      expect(succeeded.sort()).toEqual([
        '2026-12-23T08:00:02.000Z',
        '2026-12-23T08:00:04.000Z',
        '2026-12-23T08:00:06.000Z',
      ]);
      expect(attempts).toHaveLength(4);
    } finally {
      errorSpy.mockRestore();
      await runner.stop(true);
    }
  });
});
