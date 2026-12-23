/**
 * The operations double behaves like the operations it stands in for: same
 * Result shapes, per-operation fixtures, a DevSession that actually runs its
 * lifecycle. Signature conformance is
 * compile-time (the double is typed as ComposerOperations = typeof the real
 * operations); what is tested here is the behavior a host's tests depend on.
 */
import { describe, expect, test } from 'bun:test';
import { CliStructuredError } from '@internal/foundation/errors';
import { notOk, ok, okVoid } from '@internal/foundation/result';
import type { ComposerConfigSource } from '../../composer-config.ts';
import { createOperationsDouble } from '../operations-double.ts';

const ENTRY = './app/main.ts';
const CONFIG = {
  value: { extensions: [], state: { extension: 'x', create: () => undefined } },
  file: 'prisma.config.ts',
} as unknown as ComposerConfigSource;

describe('createOperationsDouble()', () => {
  test('deploy succeeds by default, with an app that deployed nothing, and records its input', async () => {
    const double = createOperationsDouble();
    const result = await double.operations.deploy(
      { entry: ENTRY, config: CONFIG, environment: 'preview' },
      {},
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.value).toEqual({
      summary: { app: 'app', nodes: [], findings: { unset: [] } },
      durationMs: 0,
    });
    expect(double.calls.deploy).toEqual([{ entry: ENTRY, config: CONFIG, environment: 'preview' }]);
  });

  test('a fixture failure comes back exactly as given', async () => {
    const failure = new CliStructuredError('DEPLOY.ENVIRONMENT_INVALID', 'Bad environment.', {
      fix: 'Pick a valid environment.',
    });
    const double = createOperationsDouble({ deploy: notOk(failure) });
    const result = await double.operations.deploy({ entry: ENTRY, config: CONFIG }, {});
    expect(!result.ok && result.failure).toBe(failure);
  });

  test("deploy awaits the input's check with the app's name, then goes on", async () => {
    const names: string[] = [];
    const beforeAssemble = async ({ name }: { readonly name: string }) => {
      names.push(name);
      return okVoid();
    };
    const summary = { app: 'shop', nodes: [], findings: { unset: [] } };
    const input = { entry: ENTRY, config: CONFIG, beforeAssemble };

    const named = await createOperationsDouble().operations.deploy({ ...input, name: 'given' }, {});
    await createOperationsDouble().operations.deploy(input, {});
    const shop = createOperationsDouble({ deploy: ok({ summary, durationMs: 0 }) });
    await shop.operations.deploy(input, {});
    await shop.operations.deploy({ ...input, name: 'given' }, {});

    expect(named.ok).toBe(true);
    expect(names).toEqual(['given', 'app', 'shop', 'given']);
  });

  test("a refusal from the input's check fails the deploy, before any fixture event", async () => {
    const double = createOperationsDouble({
      deployEvents: [{ kind: 'step-started', step: { name: 'connect' } }],
    });
    const seen: string[] = [];
    const nextActions = [{ kind: 'run-command' as const, label: 'Relink', command: 'relink' }];

    const result = await double.operations.deploy(
      {
        entry: ENTRY,
        config: CONFIG,
        onEvent: (event) => seen.push(event.kind),
        beforeAssemble: () =>
          notOk(
            Object.assign(new Error('Linked elsewhere.'), {
              code: 'PROJECT.LINK_MISMATCH' as const,
              nextActions,
            }),
          ),
      },
      {},
    );

    if (result.ok) throw new Error('expected the deploy to be refused');
    expect(CliStructuredError.is(result.failure)).toBe(true);
    expect(result.failure).toMatchObject({ code: 'PROJECT.LINK_MISMATCH', nextActions });
    expect(seen).toEqual([]);
  });

  test('deploy replays every fixture event, and an onEvent that throws does not fail it', async () => {
    const double = createOperationsDouble({
      deployEvents: [
        { kind: 'step-started', step: { name: 'prepare' } },
        { kind: 'step-finished', step: { name: 'prepare' }, outcome: 'ok', durationMs: 5 },
      ],
    });
    const seen: string[] = [];
    const result = await double.operations.deploy(
      {
        entry: ENTRY,
        config: CONFIG,
        onEvent: (event) => {
          seen.push(event.kind);
          throw new Error('renderer bug');
        },
      },
      {},
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['step-started', 'step-finished']);
  });

  test('the DevSession double runs the whole lifecycle: ready, endpoints, stop, closed', async () => {
    const endpoints = [{ address: 'web', url: 'http://localhost:3000' }];
    const double = createOperationsDouble({ devEndpoints: endpoints });
    const events: Array<{ kind: string }> = [];
    const result = await double.operations.dev(
      {
        entry: ENTRY,
        config: CONFIG,
        onEvent: (event) => events.push(event),
      },
      {},
    );
    const session = result.assertOk();
    expect(session.endpoints).toEqual(endpoints);
    expect(events.map((event) => event.kind)).toEqual(['ready']);

    let closed = false;
    void session.closed.then(() => {
      closed = true;
    });
    await session.stop();
    await session.closed;
    expect(closed).toBe(true);
    expect(events.map((event) => event.kind)).toEqual(['ready', 'stopping', 'stopped']);

    // Idempotent: a second stop emits nothing further.
    await session.stop();
    expect(events).toHaveLength(3);
  });
});
