import { expect, test } from 'bun:test';

test('the entrypoint counts from the start of its process, and triggers the job', async () => {
  const triggered = Promise.withResolvers<unknown>();
  const entrypointReached = Promise.withResolvers<number>();
  const runner = Bun.serve({
    port: 0,
    fetch: async (req) => {
      triggered.resolve(await req.json());
      return Response.json({ ok: true });
    },
  });
  const scheduler = Bun.spawn(
    [process.execPath, `${import.meta.dir}/slow-boot-scheduler.ts`, runner.url.href],
    { ipc: (reachedAt) => entrypointReached.resolve(reachedAt), stdout: 'pipe' },
  );
  try {
    expect(await triggered.promise).toMatchObject({ jobId: 'tick' });
    scheduler.kill();

    const output = await scheduler.stdout.text();
    const countsFrom = /cron: scheduling tick from (\S+)/.exec(output)?.[1] ?? '';
    expect(Date.parse(countsFrom)).toBeLessThan((await entrypointReached.promise) - 1_000);
  } finally {
    scheduler.kill();
    await runner.stop(true);
  }
}, 20_000);
