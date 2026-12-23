/** Run by scheduler-entrypoint.test.ts as its own process: boots the real entrypoint, slowly. */
import { bootstrapService } from '@internal/prisma-cloud/testing';
import { cronScheduler } from '../scheduler.ts';

await bootstrapService(
  cronScheduler(),
  {
    service: { port: 4599 },
    inputs: { trigger: { url: process.argv[2] ?? '' } },
    input: { jobs: [{ jobId: 'tick', every: '1s' }] },
  },
  async () => {
    // The test expects the entrypoint to count from more than a second before this ends.
    await Bun.sleep(1_100);
    process.send?.(Date.now());
    await import('../execution/scheduler-entrypoint.ts');
  },
);
