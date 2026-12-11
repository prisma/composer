import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { blindCast } from '@internal/foundation/casts';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import {
  handOverConnection,
  type MigrateCommandProps,
  migrateCommandProviderService,
} from '../migrate-command-resource.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(file: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} was not written`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test.skipIf(process.platform === 'win32')(
  'a cancelled update ends only after its migrate command has stopped',
  async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-migrate-resource-'));
    dirs.push(cwd);
    const reconcile = blindCast<
      (input: { readonly news: MigrateCommandProps }) => Effect.Effect<unknown, unknown>,
      'test-only: this reconcile reads only `news` and needs no engine service'
    >(migrateCommandProviderService().reconcile);
    const fiber = Effect.runFork(
      reconcile({
        news: {
          address: 'shop.database',
          command:
            "trap 'sleep 1; touch stopped; exit 0' TERM; touch ready; while :; do sleep 0.1; done",
          cwd,
          connection: handOverConnection('shop.database', {
            DATABASE_URL: 'postgres://user:direct@db.example/app',
            DATABASE_URL_POOLED: 'postgres://user:pooled@pool.example/app',
          }),
        },
      }),
    );
    await waitFor(path.join(cwd, 'ready'));

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(fs.existsSync(path.join(cwd, 'stopped'))).toBe(true);
  },
  10_000,
);
