import { expect, test } from 'bun:test';
import { type } from 'arktype';

const triggerBody = type({ jobId: 'string', scheduledAt: 'string' });

test('the entrypoint triggers a run that fell due while its process was booting', async () => {
  const firstTrigger = Promise.withResolvers<typeof triggerBody.infer>();
  const entrypointReached = Promise.withResolvers<number>();
  const runner = Bun.serve({
    port: 0,
    fetch: async (req) => {
      firstTrigger.resolve(triggerBody.assert(await req.json()));
      return Response.json({ ok: true });
    },
  });
  const scheduler = Bun.spawn(
    [process.execPath, `${import.meta.dir}/slow-boot-scheduler.ts`, runner.url.href],
    { ipc: (reachedAt) => entrypointReached.resolve(reachedAt), stdout: 'ignore' },
  );
  try {
    const { jobId, scheduledAt } = await firstTrigger.promise;

    expect(jobId).toBe('tick');
    expect(Date.parse(scheduledAt)).toBeLessThanOrEqual(await entrypointReached.promise);
  } finally {
    scheduler.kill();
    await runner.stop(true);
  }
}, 20_000);
