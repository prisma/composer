/** Every resource type a deploy manages is known to hold data or not, so a new one can't be deleted without a question because nobody thought of it. */
import { expect, test } from 'bun:test';
import { blindCast } from '@internal/foundation/casts';
import type { ManagementApiClient } from '@internal/lowering';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { prismaCloud } from '../control/extension.ts';

/** Types that hold nothing a user stored. A deploy makes them again; generated secrets get a new value, which ADR-0077 accepts. */
const WITHOUT_DATA = [
  'Prisma.App',
  'Prisma.BucketAccessKey',
  'Prisma.Connection',
  'Prisma.CustomDomain',
  'Prisma.Deployment',
  'Prisma.EnvironmentVariable',
  'Prisma.RoutingUrl',
  'Prisma.RoutingUrlRequiredRecords',
  'PrismaCloud.GeneratedParam',
  'PrismaCloud.MigrateCommand',
  'PrismaCloud.PgWarm',
  'PrismaCloud.S3Credentials',
  'PrismaCloud.ServiceKey',
  'PrismaCloud.ServiceVariableNames',
  'PrismaOrm.Migration',
];

/** Deleting one would take every environment with it, but no release has ever declared one (ADR-0077). */
const NEVER_DECLARED = ['Prisma.Project'];

const isProvider = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && 'reconcile' in value && 'delete' in value;

test('each type the providers register is a data resource or listed as one without data', async () => {
  const extension = prismaCloud({ workspaceId: 'ws_1' });
  const providers = extension.providers?.({
    credentials: {
      workspaceId: 'ws_1',
      client: blindCast<ManagementApiClient, 'building the providers calls no API'>({}),
    },
  });
  if (providers === undefined) throw new Error('the extension declares no providers');

  const context = await Effect.runPromise(Effect.scoped(Layer.build(providers)));
  const registered = [...context.mapUnsafe].flatMap(([type, value]) =>
    isProvider(value) ? [type] : [],
  );

  expect(registered).toContain('Prisma.Database');
  expect(registered.sort()).toEqual(
    [...Object.keys(extension.dataResources ?? {}), ...WITHOUT_DATA, ...NEVER_DECLARED].sort(),
  );
});
