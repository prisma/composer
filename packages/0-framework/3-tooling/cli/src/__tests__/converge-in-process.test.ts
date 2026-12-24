/**
 * The in-process converge against Alchemy's real plan and apply engine, with
 * an in-memory state store and a fake extension whose one resource node
 * creates nothing on any platform.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Contract, module, resource } from '@internal/core';
import type {
  ExtensionDescriptor,
  PrismaAppConfig,
  UnsetPlatformVariable,
} from '@internal/core/config';
import {
  type DeploymentResult,
  type LowerOptions,
  lower,
  toProviderError,
} from '@internal/core/deploy';
import { devState, localTargetProviders } from '@internal/core/local-target';
import { CliStructuredError } from '@internal/foundation/errors';
import * as Alchemist from 'alchemy/Alchemist';
import * as Interaction from 'alchemy/Interaction';
import * as State from 'alchemy/State';
import { InMemoryService } from 'alchemy/State/InMemoryState';
import * as Cause from 'effect/Cause';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import {
  type ConvergeEvent,
  type ConvergeRequest,
  convergeInProcess,
  failureReasons,
  toConvergeEvent,
} from '../converge-in-process.ts';
import { failureReasonsText } from '../failure-reasons.ts';
import { deployWithDeps } from '../operations/deploy.ts';
import { SecretRedaction } from '../redaction.ts';

const thingContract: Contract<'fake/thing', unknown> = Object.freeze({
  kind: 'fake/thing',
  __cmp: {},
  satisfies: (required: Contract<'fake/thing', unknown>) => required.kind === 'fake/thing',
});

const app = () =>
  module('shop', {}, (h) => {
    h.provision(resource({ name: 'thing', extension: 'test/pack', provides: thingContract }), {
      id: 'thing',
    });
    return {};
  });

interface Fixture {
  readonly config: PrismaAppConfig;
  /** True once the state store's scope has closed, which is when a remote store releases its lease. */
  readonly released: () => boolean;
  /** How many times the state store's scope has closed. */
  readonly releases: () => number;
}

/** What an in-memory state store holds: each stack's stages, and each stage's resources by FQN. */
type StoredState = NonNullable<Parameters<typeof InMemoryService>[0]>;

/** The state store is in memory, over `stored`. `list`, when given, replaces the store's listing of a stage's resources. */
function fixture(
  lowerThing: ExtensionDescriptor['nodes'][string],
  stored: StoredState = {},
  list?: Effect.Effect<readonly string[]>,
): Fixture {
  let releases = 0;
  const state = Layer.effect(
    State.State,
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          releases += 1;
        }),
      );
      const store = InMemoryService(stored);
      return list === undefined
        ? store
        : State.State.of(Effect.map(store, (service) => ({ ...service, list: () => list })));
    }),
  );
  const extension: ExtensionDescriptor = { id: 'test/pack', nodes: { 'fake/thing': lowerThing } };
  return {
    config: { extensions: [extension], state: { extension: 'test/pack', create: () => state } },
    released: () => releases > 0,
    releases: () => releases,
  };
}

function storedResources(stored: StoredState): string[] {
  return Object.values(stored).flatMap((stages) =>
    Object.values(stages).flatMap((resources) => Object.keys(resources)),
  );
}

const reportsThing = Object.assign(
  () =>
    Effect.succeed({
      outputs: {},
      entities: [{ kind: 'thing', id: 'thing-1', url: 'https://thing.example' }],
    }),
  { kind: 'resource' as const },
);

function tmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-converge-')));
}

function request(
  config: PrismaAppConfig,
  extra: Partial<LowerOptions> = {},
  overrides: Partial<ConvergeRequest> = {},
): ConvergeRequest {
  return {
    operation: 'deploy',
    stack: lower(app(), config, {
      name: 'shop',
      bundles: {},
      containers: new Map(),
      preflightPayloads: new Map(),
      ...extra,
    }),
    stage: 'test',
    cwd: tmpDir(),
    env: {},
    dataLoss: 'permitted',
    ...overrides,
  };
}

describe('convergeInProcess', () => {
  test('plans and applies in this process, and the report hook hands back the deployment as a value', async () => {
    const { config, released } = fixture(reportsThing);
    let reported: DeploymentResult | undefined;
    const events: ConvergeEvent[] = [];

    const outcome = await convergeInProcess(
      request(
        config,
        {
          report: (result) => {
            reported = result;
          },
        },
        { onEvent: (event) => events.push(event) },
      ),
    );

    expect(outcome).toEqual({ kind: 'applied' });
    expect(reported?.nodes.map((node) => [node.address, node.entities])).toEqual([
      ['shop.thing', [{ kind: 'thing', id: 'thing-1', url: 'https://thing.example' }]],
    ]);
    expect(released()).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'resource',
        fqn: 'composer-deployment-report',
        phase: 'done',
      }),
    );
  });

  const observing = (
    seen: { token?: string | undefined; cwd?: string },
    end: Effect.Effect<never, unknown> | undefined,
  ) =>
    fixture(
      Object.assign(
        () =>
          Effect.sync(() => {
            seen.token = process.env['COMPOSER_TEST_TOKEN'];
            seen.cwd = process.cwd();
          }).pipe(Effect.andThen(end ?? Effect.succeed({ outputs: {}, entities: [] }))),
        { kind: 'resource' as const },
      ),
    );

  test('restores the environment and working directory after a failed or interrupted run, and when it cannot change directory', async () => {
    const before = process.cwd();
    process.env['COMPOSER_TEST_KEEP'] = 'shell';
    const env = { COMPOSER_TEST_TOKEN: 'tok', COMPOSER_TEST_KEEP: undefined };
    const controller = new AbortController();
    const failedSeen: { token?: string | undefined; cwd?: string } = {};
    const failing = observing(
      failedSeen,
      Effect.fail(new Error('no')) as Effect.Effect<never, unknown>,
    );
    const interrupting = observing(
      {},
      Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.never)),
    );
    const cwd = tmpDir();

    const failed = await convergeInProcess(request(failing.config, {}, { cwd, env }));
    const interrupted = await convergeInProcess(
      request(interrupting.config, {}, { cwd, env, signal: controller.signal }),
    );
    const missingDir = await convergeInProcess(
      request(failing.config, {}, { cwd: path.join(cwd, 'gone'), env }),
    );

    expect(failedSeen).toEqual({ token: 'tok', cwd });
    expect(failed.kind).toBe('failed');
    expect(interrupted.kind).toBe('interrupted');
    expect(missingDir.kind).toBe('failed');
    expect(process.env['COMPOSER_TEST_TOKEN']).toBeUndefined();
    expect(process.env['COMPOSER_TEST_KEEP']).toBe('shell');
    expect(process.cwd()).toBe(before);
    delete process.env['COMPOSER_TEST_KEEP'];
  });

  test('refuses a second converge while one runs, and runs again once it ends', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { config } = observing(
      {},
      Effect.sync(() => started()).pipe(Effect.andThen(Effect.never)),
    );

    const first = convergeInProcess(request(config, {}, { signal: controller.signal }));
    await running;
    const second = await convergeInProcess(request(fixture(reportsThing).config));
    controller.abort();
    await first;
    const third = await convergeInProcess(request(fixture(reportsThing).config));

    expect(second).toEqual({ kind: 'refused', reason: 'already-running' });
    expect(third).toEqual({ kind: 'applied' });
  });

  test("Alchemy's interaction output goes to stderr, never stdout", async () => {
    const { config } = fixture(
      Object.assign(
        () =>
          Effect.gen(function* () {
            const interaction = yield* Interaction.Interaction;
            yield* interaction.output.info('state store bootstrapped');
            return { outputs: {}, entities: [] };
          }),
        { kind: 'resource' as const },
      ),
    );
    const stdout = spyOn(process.stdout, 'write');
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await convergeInProcess(request(config))).toEqual({ kind: 'applied' });
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
        'state store bootstrapped',
      );
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  test("Alchemy's interaction output goes to the request's output when it has one", async () => {
    const { config } = fixture(
      Object.assign(
        () =>
          Effect.gen(function* () {
            const interaction = yield* Interaction.Interaction;
            yield* interaction.output.info('state store bootstrapped');
            return { outputs: {}, entities: [] };
          }),
        { kind: 'resource' as const },
      ),
    );
    const written: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(
        await convergeInProcess(request(config, {}, { output: (text) => written.push(text) })),
      ).toEqual({ kind: 'applied' });
      expect(written.join('')).toContain('state store bootstrapped');
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toContain(
        'state store bootstrapped',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  test("a throw from the request's output does not fail the apply", async () => {
    const { config } = fixture(
      Object.assign(
        () =>
          Effect.gen(function* () {
            const interaction = yield* Interaction.Interaction;
            yield* interaction.output.info('state store bootstrapped');
            return { outputs: {}, entities: [] };
          }),
        { kind: 'resource' as const },
      ),
    );
    let calls = 0;

    const outcome = await convergeInProcess(
      request(
        config,
        {},
        {
          output: () => {
            calls += 1;
            throw new Error('closed pipe');
          },
        },
      ),
    );

    expect(outcome).toEqual({ kind: 'applied' });
    expect(calls).toBeGreaterThan(0);
  });

  test('one converge per process holds across two copies of the module', async () => {
    const copy: typeof import('../converge-in-process.ts') = await import(
      `../converge-in-process.ts?copy=${String(Date.now())}`
    );
    expect(copy.convergeInProcess).not.toBe(convergeInProcess);
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { config } = observing(
      {},
      Effect.sync(() => started()).pipe(Effect.andThen(Effect.never)),
    );

    const first = convergeInProcess(request(config, {}, { signal: controller.signal }));
    await running;
    const second = await copy.convergeInProcess(request(fixture(reportsThing).config));
    controller.abort();
    await first;

    expect(second).toEqual({ kind: 'refused', reason: 'already-running' });
  });

  test('restores the environment and keeps the outcome when the working directory cannot be restored', async () => {
    const before = process.cwd();
    const doomed = tmpDir();
    process.chdir(doomed);
    const cwd = tmpDir();
    const { config } = fixture(
      Object.assign(
        () =>
          Effect.sync(() => {
            fs.rmSync(doomed, { recursive: true, force: true });
            return { outputs: {}, entities: [] };
          }),
        { kind: 'resource' as const },
      ),
    );
    try {
      const outcome = await convergeInProcess(
        request(config, {}, { cwd, env: { COMPOSER_TEST_TOKEN: 'tok' } }),
      );

      expect(outcome).toEqual({ kind: 'applied' });
      expect(process.env['COMPOSER_TEST_TOKEN']).toBeUndefined();
    } finally {
      process.chdir(before);
    }
    expect(await convergeInProcess(request(fixture(reportsThing).config))).toEqual({
      kind: 'applied',
    });
  });

  test('a converge whose Alchemy services cannot be built fails, and leaves the next one free to run', async () => {
    const layer = spyOn(Alchemist, 'layer').mockImplementation(() => {
      throw new Error('alchemy without Alchemist.layer');
    });
    let outcome: Awaited<ReturnType<typeof convergeInProcess>>;
    try {
      outcome = await convergeInProcess(request(fixture(reportsThing).config));
    } finally {
      layer.mockRestore();
    }

    expect(outcome).toEqual({
      kind: 'failed',
      reasons: [{ tag: 'Error', message: 'alchemy without Alchemist.layer' }],
    });
    expect(await convergeInProcess(request(fixture(reportsThing).config))).toEqual({
      kind: 'applied',
    });
  });

  test('sets the requested environment and working directory only while it runs', async () => {
    const seen: { token?: string | undefined; cwd?: string } = {};
    const { config } = fixture(
      Object.assign(
        () =>
          Effect.sync(() => {
            seen.token = process.env['COMPOSER_TEST_TOKEN'];
            seen.cwd = process.cwd();
            return { outputs: {}, entities: [] };
          }),
        { kind: 'resource' as const },
      ),
    );
    const cwd = tmpDir();
    const before = process.cwd();

    await convergeInProcess(request(config, {}, { cwd, env: { COMPOSER_TEST_TOKEN: 'tok' } }));

    expect(seen).toEqual({ token: 'tok', cwd });
    expect(process.env['COMPOSER_TEST_TOKEN']).toBeUndefined();
    expect(process.cwd()).toBe(before);
  });

  test('a failing resource comes back as a failed outcome naming the error', async () => {
    class ThingRefused extends Data.TaggedError('ThingRefused')<{ readonly message: string }> {}
    const { config, released } = fixture(
      Object.assign(() => Effect.fail(new ThingRefused({ message: 'the platform said no' })), {
        kind: 'resource' as const,
      }),
    );

    const outcome = await convergeInProcess(request(config));

    expect(outcome).toEqual({
      kind: 'failed',
      reasons: [{ tag: 'ThingRefused', message: 'the platform said no' }],
    });
    expect(released()).toBe(true);
  });

  test('an abort interrupts the plan, and the state store scope still closes', async () => {
    const controller = new AbortController();
    const { config, released } = fixture(
      Object.assign(
        () =>
          Effect.sync(() => controller.abort()).pipe(
            Effect.andThen(Effect.never),
          ) as Effect.Effect<never>,
        { kind: 'resource' as const },
      ),
    );

    const outcome = await convergeInProcess(request(config, {}, { signal: controller.signal }));

    expect(outcome).toEqual({ kind: 'interrupted' });
    expect(released()).toBe(true);
  });

  test('a destroy plans and applies in this process, and removes the stage the deploy applied from the state store', async () => {
    const stored: StoredState = {};
    const { config, releases } = fixture(reportsThing, stored);
    const cwd = tmpDir();

    const deployed = await convergeInProcess(request(config, { report: () => {} }, { cwd }));
    const afterDeploy = storedResources(stored);
    const destroyed = await convergeInProcess(request(config, {}, { operation: 'destroy', cwd }));

    expect(deployed).toEqual({ kind: 'applied' });
    expect(afterDeploy).toEqual(['composer-deployment-report']);
    expect(destroyed).toEqual({ kind: 'applied' });
    expect(stored).toEqual({ shop: {} });
    expect(releases()).toBe(2);
  });

  test('an abort interrupts a destroy while it plans, the state store scope still closes, and a second destroy finishes it', async () => {
    const stored: StoredState = {};
    const cwd = tmpDir();
    await convergeInProcess(
      request(fixture(reportsThing, stored).config, { report: () => {} }, { cwd }),
    );
    const controller = new AbortController();
    const stalled = fixture(
      reportsThing,
      stored,
      Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.never)),
    );

    const interrupted = await convergeInProcess(
      request(stalled.config, {}, { operation: 'destroy', cwd, signal: controller.signal }),
    );
    const afterInterrupt = storedResources(stored);
    const finished = await convergeInProcess(
      request(fixture(reportsThing, stored).config, {}, { operation: 'destroy', cwd }),
    );

    expect(interrupted).toEqual({ kind: 'interrupted' });
    expect(stalled.released()).toBe(true);
    expect(afterInterrupt).toEqual(['composer-deployment-report']);
    expect(finished).toEqual({ kind: 'applied' });
    expect(stored).toEqual({ shop: {} });
  });
});

const coreIndex = path.resolve(import.meta.dir, '../../../../1-core/core/src/exports/index.ts');

describe('deploy with the real in-process converge', () => {
  test("returns the summary, with the preflight's findings, as a value, writes no stack file and needs no alchemy bin", async () => {
    const unset: UnsetPlatformVariable = {
      name: 'EMAIL_API_KEY',
      readers: [{ kind: 'field', service: 'shop.api', path: 'apiKey' }],
      commands: ["prisma project variable add 'EMAIL_API_KEY=<value>'"],
    };
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'prisma.config.ts'), 'export default {};\n');
    const entry = path.join(dir, 'module.ts');
    fs.writeFileSync(
      entry,
      [
        `import { module, service } from ${JSON.stringify(coreIndex)};`,
        "export default module('shop', {}, (h) => {",
        '  h.provision(',
        "    service({ name: 'api', extension: 'test/pack', type: 'fake/service', inputs: {}, params: {},",
        "      build: { extension: 'test/build', type: 'node', module: import.meta.url, entry: 'server.js' } }),",
        "    { id: 'api' },",
        '  );',
        '  return {};',
        '});',
        '',
      ].join('\n'),
    );
    const config: PrismaAppConfig = {
      extensions: [
        {
          id: 'test/pack',
          preflight: async (input) => {
            input.report?.({ checked: 1, unset: [unset] });
            return undefined;
          },
          nodes: {
            'fake/service': {
              kind: 'service',
              provision: () => Effect.succeed(undefined),
              serialize: () => Effect.succeed(undefined),
              package: () => Effect.succeed({ path: 'artifact.tgz', sha256: 'none' }),
              deploy: () =>
                Effect.succeed({
                  outputs: {},
                  entities: [{ kind: 'service', id: 'svc-1', url: 'https://api.example' }],
                }),
            },
          },
        },
        {
          id: 'test/build',
          nodes: {
            node: {
              kind: 'build',
              assemble: () => {
                throw new Error('the test assembler stands in');
              },
            },
          },
        },
      ],
      state: fixture(reportsThing).config.state,
    };

    const result = await deployWithDeps(
      {
        config: { value: config, file: path.join(dir, 'prisma.config.ts') },
        entry,
        environment: 'test',
        cwd: dir,
      },
      {
        runAssembler: async () => ({ dir, entry: 'server.js' }),
        appConvergeEntry: { lower, converge: convergeInProcess, localTargetProviders, devState },
        credentials: { workspaceId: 'ws_1', client: {} },
      },
    );

    if (!result.ok) throw result.failure;
    expect(result.value.summary).toEqual({
      app: 'shop',
      nodes: [
        {
          address: 'shop.api',
          entities: [{ kind: 'service', id: 'svc-1', url: 'https://api.example' }],
        },
      ],
      findings: { unset: [unset] },
    });
    expect(fs.existsSync(path.join(dir, '.prisma-composer', 'alchemy.run.ts'))).toBe(false);
  });
});

describe('toConvergeEvent', () => {
  const status = (value: string) =>
    toConvergeEvent({
      type: 'apply.resource.status',
      fqn: 'shop.api',
      id: 'api',
      resourceType: 'Prisma.Deployment',
      status: value as never,
    });

  test("a resource's status becomes a phase: pending, running, done or failed", () => {
    expect(status('pending')).toMatchObject({ phase: 'pending' });
    expect(status('creating')).toMatchObject({ phase: 'running', status: 'creating' });
    expect(status('replacing')).toMatchObject({ phase: 'running' });
    expect(status('created')).toMatchObject({ phase: 'done', fqn: 'shop.api' });
    expect(status('skipped')).toMatchObject({ phase: 'done' });
    expect(status('fail')).toMatchObject({ phase: 'failed' });
  });

  test('a note becomes a log line, and plan progress is not shown', () => {
    expect(
      toConvergeEvent({ type: 'apply.resource.note', fqn: 'shop.api', id: 'api', message: 'hi' }),
    ).toEqual({ kind: 'log', severity: 'info', text: 'shop.api: hi' });
    expect(
      toConvergeEvent({
        type: 'apply.resource.note',
        fqn: 'shop.api',
        id: 'api',
        message: 'npm ci',
        kind: 'output',
      }),
    ).toMatchObject({ severity: 'verbose' });
    expect(toConvergeEvent({ type: 'plan.phase', phase: 'computing-plan' })).toBeUndefined();
  });
});

describe('failureReasons', () => {
  test('one reason per distinct error, each with its tag', () => {
    class Refused extends Data.TaggedError('Refused')<{ readonly message: string }> {}
    const cause = Cause.combine(
      Cause.fail(new Refused({ message: 'quota exceeded' })),
      Cause.combine(
        Cause.die(new Error('boom')),
        Cause.fail(new Refused({ message: 'quota exceeded' })),
      ),
    );

    expect(failureReasons(cause)).toEqual([
      { tag: 'Refused', message: 'quota exceeded' },
      { tag: 'Error', message: 'boom' },
    ]);
  });

  test('a non-error failure is kept as text', () => {
    expect(failureReasons(Cause.fail('plain'))).toEqual([{ tag: 'Unknown', message: 'plain' }]);
  });

  test('a tagged object that is not an Error keeps its tag and message', () => {
    expect(failureReasons(Cause.fail({ _tag: 'QuotaExceeded', message: 'too many apps' }))).toEqual(
      [{ tag: 'QuotaExceeded', message: 'too many apps' }],
    );
  });

  test('an object with no message is shown as JSON, not as [object Object]', () => {
    expect(failureReasons(Cause.fail({ _tag: 'Refused' }))).toEqual([
      { tag: 'Refused', message: '{"_tag":"Refused"}' },
    ]);
    expect(failureReasons(Cause.fail({ status: 503 }))).toEqual([
      { tag: 'Unknown', message: '{"status":503}' },
    ]);
  });

  test("a multi-line secret in an object's JSON is redacted by the host's redaction", () => {
    const secret = '-----BEGIN KEY-----\nabc"def\\ghi\n-----END KEY-----';
    const redaction = new SecretRedaction({});
    redaction.addKnownSecrets([{ name: 'KEY', value: secret }]);

    const [reason] = failureReasons(Cause.fail({ status: 500, body: { key: secret } }));

    expect(redaction.redact(reason?.message ?? '')).toBe(
      '{"status":500,"body":{"key":"[redacted]"}}',
    );
  });

  test('a wrapped provider failure reports the error it wraps, never the wrapper', () => {
    expect(failureReasons(Cause.fail(toProviderError(new Error('boom'))))).toEqual([
      { tag: 'Error', message: 'boom' },
    ]);
    expect(failureReasons(Cause.fail(toProviderError('connection refused')))).toEqual([
      { tag: 'Unknown', message: 'connection refused' },
    ]);
  });

  test('a structured error thrown inside a provider keeps its code as the tag', () => {
    const structured = new CliStructuredError('DEPLOY.MANAGEMENT_API_URL_CONFLICT', 'two hosts');

    const reason = {
      tag: 'DEPLOY.MANAGEMENT_API_URL_CONFLICT',
      message: 'two hosts',
      code: 'DEPLOY.MANAGEMENT_API_URL_CONFLICT',
      summary: 'two hosts',
    };
    expect(failureReasons(Cause.fail(toProviderError(structured)))).toEqual([reason]);
    expect(failureReasons(Cause.die(structured))).toEqual([reason]);
  });

  /** Another product's structured error, as its own package would build it: typed next actions, a docs link, a cause. */
  class ProductError extends Error {
    readonly code: string;
    readonly why: string | undefined;
    readonly fix: string | undefined;
    readonly nextActions: readonly unknown[];
    readonly docsUrl: string | undefined;
    constructor(
      code: string,
      summary: string,
      options: {
        readonly why?: string;
        readonly fix?: string;
        readonly nextActions?: readonly unknown[];
        readonly docsUrl?: string;
        readonly cause?: unknown;
      } = {},
    ) {
      super(summary, options.cause === undefined ? undefined : { cause: options.cause });
      this.name = 'CliStructuredError';
      this.code = code;
      this.why = options.why;
      this.fix = options.fix;
      this.nextActions = options.nextActions ?? [];
      this.docsUrl = options.docsUrl;
    }
  }

  test('a structured error from any product carries its why, its next actions as data, and its docs link', () => {
    const error = new ProductError('MIGRATION.POLICY_MISMATCH', 'The policies differ.', {
      why: 'The ref declares a policy the database lacks.',
      fix: 'Apply the policy by hand.',
      nextActions: [
        { kind: 'run-command', label: 'Apply it', command: 'prisma db migrate --to prod' },
        { kind: 'open-url', label: 'Read about policies', url: 'https://docs.example/policies' },
        { kind: 'user-choice', label: 'Ask the owner' },
        { kind: 'run-command', label: 'prisma db sign', command: 'prisma db sign' },
        {
          kind: 'run-command',
          label: 'Run both',
          commands: ['prisma a', 'prisma b'],
          reason: 'Both are needed.',
        },
        { kind: 'not-a-kind', label: 'An unknown kind is advice' },
        'a plain line',
        42,
        { kind: 'done' },
      ],
      docsUrl: 'https://docs.example/errors#MIGRATION.POLICY_MISMATCH',
    });

    expect(failureReasons(Cause.fail(toProviderError(error)))).toEqual([
      {
        tag: 'MIGRATION.POLICY_MISMATCH',
        message: 'The policies differ.',
        code: 'MIGRATION.POLICY_MISMATCH',
        summary: 'The policies differ.',
        why: 'The ref declares a policy the database lacks.',
        nextActions: [
          { kind: 'run-command', label: 'Apply it', command: 'prisma db migrate --to prod' },
          { kind: 'open-url', label: 'Read about policies', url: 'https://docs.example/policies' },
          { kind: 'user-choice', label: 'Ask the owner' },
          { kind: 'run-command', label: 'prisma db sign', command: 'prisma db sign' },
          {
            kind: 'run-command',
            label: 'Run both',
            commands: ['prisma a', 'prisma b'],
            reason: 'Both are needed.',
          },
          { kind: 'user-choice', label: 'An unknown kind is advice' },
          { kind: 'user-choice', label: 'a plain line' },
        ],
        docsUrl: 'https://docs.example/errors#MIGRATION.POLICY_MISMATCH',
      },
    ]);
  });

  test("a structured cause becomes the reason's cause, at any depth; an unstructured cause is left out", () => {
    const innermost = new ProductError('MIGRATION.PATH_NOT_FOUND', 'No path.', {
      cause: new Error('socket closed'),
    });
    const orm = new ProductError('MIGRATION.POLICY_MISMATCH', 'The policies differ.', {
      why: 'Because.',
      cause: innermost,
    });
    const composerLine = new Error(
      'db: Composer ran prisma db migrate --to prod on this database.',
      {
        cause: orm,
      },
    );

    expect(failureReasons(Cause.fail(toProviderError(composerLine)))).toEqual([
      {
        tag: 'Error',
        message: 'db: Composer ran prisma db migrate --to prod on this database.',
        cause: {
          tag: 'MIGRATION.POLICY_MISMATCH',
          message: 'The policies differ.',
          code: 'MIGRATION.POLICY_MISMATCH',
          summary: 'The policies differ.',
          why: 'Because.',
          cause: {
            tag: 'MIGRATION.PATH_NOT_FOUND',
            message: 'No path.',
            code: 'MIGRATION.PATH_NOT_FOUND',
            summary: 'No path.',
          },
        },
      },
    ]);
  });

  test("an error whose fix is the prose copy of its next actions keeps only the next actions, so its advice prints once, as the ORM's own CLI prints it", () => {
    const recovery =
      "Make the ref match the database, or have whoever owns the database apply the ref's policies.";
    const error = new ProductError(
      'MIGRATION.POLICY_MISMATCH',
      "The ref's policies differ from the database's",
      {
        why: 'prod declares change: migrate; the database has change: migrate, reconcile.',
        fix: recovery,
        nextActions: [{ kind: 'user-choice', label: recovery }],
      },
    );

    const [reason] = failureReasons(Cause.fail(error));

    expect(reason?.fix).toBeUndefined();
    expect(reason?.nextActions).toEqual([{ kind: 'user-choice', label: recovery }]);
    expect(
      failureReasonsText(reason === undefined ? [] : [reason]).split(`→ ${recovery}`),
    ).toHaveLength(2);
  });

  test('a fix with no next actions is kept', () => {
    const [reason] = failureReasons(
      Cause.fail(new ProductError('A.B', 'summary', { fix: 'Do this.' })),
    );

    expect(reason?.fix).toBe('Do this.');
  });

  test('a structured error below an unstructured wrapper is still the cause', () => {
    class Wrapped extends Data.TaggedError('Wrapped')<{
      readonly message: string;
      readonly cause: unknown;
    }> {}
    const structured = new ProductError('MIGRATION.UNKNOWN_REF', 'Unknown ref "prod"');
    const error = new Wrapped({
      message: 'the provider failed',
      cause: new Error('a plain wrapper', { cause: structured }),
    });

    const [reason] = failureReasons(Cause.fail(error));

    expect(reason?.tag).toBe('Wrapped');
    expect(reason?.cause?.code).toBe('MIGRATION.UNKNOWN_REF');
  });

  test('a cause chain that loops back on itself ends instead of recursing forever', () => {
    const first = new ProductError('A.FIRST', 'first');
    const second = new ProductError('A.SECOND', 'second', { cause: first });
    Object.defineProperty(first, 'cause', { value: second });

    const [reason] = failureReasons(Cause.fail(first));

    expect(reason?.cause?.code).toBe('A.SECOND');
    expect(reason?.cause?.cause).toBeUndefined();
  });

  test('a structured reason survives JSON and a structured clone unchanged', () => {
    const error = new ProductError('MIGRATION.POLICY_MISMATCH', 'The policies differ.', {
      why: 'Because.',
      nextActions: [{ kind: 'user-choice', label: 'Decide' }],
      cause: new ProductError('MIGRATION.INNER', 'Inner.'),
    });
    const [reason] = failureReasons(Cause.fail(error));

    expect(JSON.parse(JSON.stringify(reason))).toEqual(reason);
    expect(structuredClone(reason)).toEqual(reason);
  });
});
