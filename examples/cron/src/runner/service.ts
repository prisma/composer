/** This app's cron schedule (ADR-0020). Short intervals keep the keep-awake canary quick. */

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
  deleteOldSessions: { cron: '0 2 * * *', timeZone: 'America/Chicago' },
});

export default compute({
  name: 'runner',
  deps: { worker: rpc(workerContract) },
  build: node({ module: import.meta.url, entry: '../../dist/runner/server.mjs' }),
  expose: { trigger: triggerContract },
});
