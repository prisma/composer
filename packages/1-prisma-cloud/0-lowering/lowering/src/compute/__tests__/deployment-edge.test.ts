/**
 * The deployment's ordering edge, against the REAL Output machinery and the REAL
 * `Prisma.Deployment` provider (an eager-collapse stub cannot represent the
 * unresolved half of planning). Everything the deployment waits for, and the app,
 * are upstream of it, and the artifact comparison still runs while one of them is
 * unresolved (see deployment-edge.ts for why only the `app` prop keeps that true).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as Prisma from '@internal/prisma-provider';
import * as Output from 'alchemy/Output';
import type * as Provider from 'alchemy/Provider';
import { Stack } from 'alchemy/Stack';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { sha256, sha256Object } from 'alchemy/Util/sha256';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import type * as Redacted from 'effect/Redacted';
import { appAfter } from '../deployment-edge.ts';

/** A stack the resource constructors register into; nothing ever applies it. */
const stack = { name: 'shop', stage: 'prod', resources: {}, bindings: {}, actions: {} };

const registered = <A>(effect: Effect.Effect<A, never, unknown>): A =>
  Effect.runSync(
    effect.pipe(Effect.provideService(Stack, stack as never)) as Effect.Effect<A, never, never>,
  );

const app = registered(
  Prisma.App('auth-svc', { project: 'proj-1', displayName: 'auth', regionId: 'us-east-1' }),
);

const producer = registered(
  Prisma.App('producer-svc', { project: 'proj-1', displayName: 'producer', regionId: 'us-east-1' }),
);

const database = registered(Prisma.Database('orders-db', { project: 'proj-1', name: 'orders' }));

const waits = [producer.appId, database.databaseId];

const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deployment-edge-'));
const artifactPath = path.join(artifactDir, 'auth.tar.gz');
fs.writeFileSync(artifactPath, 'artifact-generation-2');

afterAll(() => {
  fs.rmSync(artifactDir, { recursive: true, force: true });
});

/** The deploy hook's props, built by the same helper the descriptor uses. */
const deploymentProps = (triggers?: Record<string, unknown>) => ({
  app: appAfter(app.appId, waits),
  artifactPath,
  artifactContentType: 'application/gzip',
  portMapping: { http: 8080 },
  ...(triggers !== undefined ? { triggers } : {}),
  start: true,
  promote: true,
});

/** The provider's own fingerprint for the bytes on disk — its formula, its hashes. */
const artifactFingerprint = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const digest = yield* sha256(fs.readFileSync(artifactPath));
      return yield* sha256Object({ artifact: digest, contentType: 'application/gzip' });
    }),
  );

const apiDeployment = {
  id: 'dep-1',
  type: 'deployment',
  url: 'https://api.prisma.io/v1/deployments/dep-1',
  foundryVersionId: 'fv-1',
  status: 'running',
  previewDomain: 'dep-1.preview.prisma.app',
  createdAt: '2025-01-01T00:00:00.000Z',
};

/** Only the endpoints a diff may touch; a create would be a test failure. */
const stubClient = {
  getDeployment: (id: string) =>
    id === 'dep-1' ? Effect.succeed(apiDeployment) : Effect.die(`unexpected getDeployment ${id}`),
  listAppDeployments: () => Effect.succeed([apiDeployment]),
  createAppDeployment: () => Effect.die('a diff must not create a deployment'),
} as unknown as Prisma.PrismaManagementClient;

// Same `any` leak through Provider.effect's typing the state tests document:
// the stubbed PrismaClient is the only real requirement and it IS provided.
const deploymentService = () =>
  Effect.runPromise(
    Prisma.Deployment.Provider.pipe(
      Effect.provide(
        Prisma.DeploymentProvider().pipe(
          Layer.provide(Layer.succeed(Prisma.PrismaClient, stubClient)),
        ),
      ),
    ) as Effect.Effect<Provider.ProviderService<Prisma.Deployment>, never, never>,
  );

const persistedOutput = (
  artifactHash: string,
  triggersHash?: Redacted.Redacted<string> | string,
) => ({
  deploymentId: 'dep-1',
  appId: 'app-1',
  foundryVersionId: 'fv-1',
  status: 'running',
  previewDomain: null,
  artifactHash,
  ...(triggersHash !== undefined ? { triggersHash } : {}),
  appEndpointDomain: 'auth.prisma.app',
  createdAt: '2025-01-01T00:00:00.000Z',
});

/**
 * `news` as the planner hands it over while a resource the deployment waits for is
 * changing: the combined `app` expression cannot resolve, every other prop is a value. `olds` are the previous deploy's
 * persisted props, where `app` had resolved to the app id.
 */
const diffAgainst = async (
  output: Record<string, unknown>,
  triggers: { old?: Record<string, unknown>; new?: Record<string, unknown> } = {},
) => {
  const service = await deploymentService();
  if (service.diff === undefined) throw new Error('provider must expose diff');
  return Effect.runPromise(
    service
      .diff({
        id: 'auth-deploy',
        fqn: 'auth-deploy',
        instanceId: 'inst-deploy',
        olds: { ...deploymentProps(triggers.old), app: 'app-1' },
        news: deploymentProps(triggers.new),
        output,
        session: undefined,
        bindings: [],
      } as never)
      .pipe(Effect.provide(PlatformServices)) as Effect.Effect<unknown, never, never>,
  );
};

describe('appAfter — the edge Alchemy actually plans on', () => {
  test('everything it waits for AND the app are upstream of the deployment', () => {
    const upstream = Output.upstreamAny(deploymentProps());
    expect(Object.keys(upstream).sort()).toEqual(['auth-svc', 'orders-db', 'producer-svc']);
  });

  test('the combined expression still resolves to the app id — not another id or a tuple', () => {
    const resolved = Effect.runSync(
      Output.evaluate(appAfter(app.appId, waits), {
        'auth-svc': { appId: 'app-123' },
        'producer-svc': { appId: 'app-456' },
        'orders-db': { databaseId: 'db-1' },
      }) as Effect.Effect<string>,
    );
    expect(resolved).toBe('app-123');
  });

  test('a service that waits for nothing passes the app id straight through', () => {
    expect(Object.keys(Output.upstreamAny({ app: appAfter(app.appId, []) }))).toEqual(['auth-svc']);
  });

  test('the artifact props are plain values, never expressions', () => {
    const props = deploymentProps();
    expect(Output.isOutput(props.artifactPath)).toBe(false);
    expect(Output.isOutput(props.artifactContentType)).toBe(false);
    expect(Output.isOutput(props.portMapping)).toBe(false);
    // The unresolved half is confined to `app`, so the provider's replacement block stays resolved.
    expect(Output.isOutput(props.app)).toBe(true);
  });
});

describe('Deployment.diff while something it waits for is still unresolved', () => {
  test('a changed artifact plans a REPLACE — the code change is not dropped', async () => {
    const diff = await diffAgainst(persistedOutput('the-previous-generations-fingerprint'));
    expect(diff).toEqual({ action: 'replace' });
  });

  test('an identical artifactPath plans no replacement', async () => {
    const diff = await diffAgainst(persistedOutput(await artifactFingerprint()));
    // An update, not a replace: with the SAME path and bytes, the provider reuses
    // the deployment and only re-asserts start/promote.
    expect(diff).toEqual({ action: 'update' });
  });
});

/** The compute descriptor's triggers: one `<name>:updatedAt` member per platform variable the input document names. */
const platformVariableTriggers = (updatedAt = '2026-01-02T00:00:00.000Z') => ({
  'STRIPE_KEY:updatedAt': updatedAt,
});

/** The provider's recorded fingerprint for these triggers — its salt, its formula (`triggersHashOf`), so the diff compares against exactly what a prior apply persisted. */
const recordedTriggersHash = (triggers: Record<string, unknown>) =>
  Effect.runPromise(
    sha256Object({
      salt: 'alchemy/Prisma.Deployment/triggers/v1',
      triggers,
    }),
  );

describe("the platform variable triggers, against the provider's diff", () => {
  test('nothing changed — the provider reuses the deployment rather than replacing it', async () => {
    const unchanged = platformVariableTriggers();
    const diff = await diffAgainst(
      persistedOutput(await artifactFingerprint(), await recordedTriggersHash(unchanged)),
      { old: unchanged, new: unchanged },
    );
    expect(diff).toEqual({ action: 'update' });
  });

  test('a platform variable that changed plans a replace', async () => {
    const old = platformVariableTriggers();
    const diff = await diffAgainst(
      persistedOutput(await artifactFingerprint(), await recordedTriggersHash(old)),
      { old, new: platformVariableTriggers('2026-06-30T09:15:00.000Z') },
    );
    expect(diff).toEqual({ action: 'replace' });
  });

  test('a changed artifact plans a replace under unchanged triggers', async () => {
    const unchanged = platformVariableTriggers();
    const diff = await diffAgainst(
      persistedOutput('the-previous-artifacts-fingerprint', await recordedTriggersHash(unchanged)),
      { old: unchanged, new: unchanged },
    );
    expect(diff).toEqual({ action: 'replace' });
  });
});
