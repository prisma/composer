/**
 * The one source of truth for this app's cron schedule (ADR-0020): the job
 * ids `serveSchedule` forces a handler for, and when each
 * job runs.
 */

import node from '@prisma/composer/node';
import { rpc } from '@prisma/composer/service-rpc';
import { compute } from '@prisma/composer-prisma-cloud';
import { defineSchedule, triggerContract } from '@prisma/composer-prisma-cloud/cron';
import { workerContract } from '../worker/contract.ts';

// `heartbeat` is the keep-awake canary's job (scripts/cron-keep-awake-canary.ts):
// a multi-minute interval only fires if the scheduler survives Compute's idle timeout.
export const schedule = defineSchedule({
  tick: '2s',
  mrr: '5s',
  heartbeat: '5m',
  sendReminders: { daily: '02:00', timeZone: 'America/Chicago' },
});

export default compute({
  name: 'runner',
  deps: { worker: rpc(workerContract) },
  build: node({ module: import.meta.url, entry: '../../dist/runner/server.mjs' }),
  expose: { trigger: triggerContract },
});
