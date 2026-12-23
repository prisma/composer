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
    // Longer than the interval, so a run falls due before the entrypoint is reached.
    await Bun.sleep(1_100);
    process.send?.(Date.now());
    await import('../execution/scheduler-entrypoint.ts');
  },
);
