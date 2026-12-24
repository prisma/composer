/**
 * Type-level surface (spec § Test plan): the factory shapes (`auth()`'s
 * deps/expose/input), the binding types each dependency hydrates to, the
 * wire record types, and the port-to-slot wiring assignability. Type-only
 * (vitest --typecheck via tsc, never executed) — mirrors email's
 * module.test-d.ts.
 */
import type { DependencyEnd, ModuleNode, Pointer, RefPort } from '@internal/core';
import { appRoot, module } from '@internal/core';
import { emailSendContract, type emailSender } from '@internal/email';
import { type RawHttpClient, rawHttp, type rawHttpContract } from '@internal/http';
import node from '@internal/node';
import { compute, type rawPostgresContract, serviceOrigin } from '@internal/prisma-cloud';
import type { PostgresContract } from '@internal/prisma-cloud/orm';
import { dataContract, postgres } from '@internal/prisma-cloud/orm';
import { type Client, rpc } from '@internal/service-rpc';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { type } from 'arktype';
import { expectTypeOf, test } from 'vitest';
import { auth } from '../auth-module.ts';
import {
  type authAdminContract,
  authDb,
  authSessionContract,
  type JwtVerifier,
  jwtVerifier,
  type SessionRecord,
  type UserRecord,
  type VerifiedSession,
} from '../contract.ts';
import packContractJson from '../pack/contract.json' with { type: 'json' };
import { authProxy } from '../proxy.ts';
import type { AuthTemplates } from '../templates.ts';

const build = node({ module: import.meta.url, entry: '../dist/x.mjs' });

/** A minimal provider of the `email` boundary dep — exposes only `send`, satisfying `emailSender(authTemplates)`'s required contract. */
const mailProvider = () =>
  compute({ name: 'mailProvider', deps: {}, build, expose: { send: emailSendContract } });

test('auth() is a ModuleNode with the db + email boundary deps, three ports, and an input schema', () => {
  const m = auth();
  const asModule: ModuleNode<
    { db: ReturnType<typeof authDb>; email: ReturnType<typeof emailSender<AuthTemplates>> },
    {
      api: typeof rawHttpContract;
      session: typeof authSessionContract;
      admin: typeof authAdminContract;
    },
    StandardSchemaV1
  > = m;
  void asModule;
});

test("auth()'s input is baseUrl, a wrapped string field", () => {
  expectTypeOf<
    StandardSchemaV1.InferInput<NonNullable<ReturnType<typeof auth>['inputSchema']>>
  >().toEqualTypeOf<{ baseUrl: string | Pointer<string> }>();
});

test('the dependency factories hydrate to their pinned binding types', () => {
  expectTypeOf(rawHttp()).toExtend<DependencyEnd<RawHttpClient, typeof rawHttpContract>>();
  expectTypeOf(jwtVerifier()).toExtend<DependencyEnd<JwtVerifier, typeof rawHttpContract>>();
  expectTypeOf(authProxy()).toExtend<
    DependencyEnd<(request: Request) => Promise<Response>, typeof rawHttpContract>
  >();
  // @ts-expect-error authProxy(api) is retired
  authProxy({ url: 'https://auth.example' });
  expectTypeOf(authDb()).toExtend<DependencyEnd<{ url: string }, PostgresContract>>();
});

test('a verified session carries the pinned claim projections', () => {
  expectTypeOf<VerifiedSession['userId']>().toEqualTypeOf<string>();
  expectTypeOf<VerifiedSession['sessionId']>().toEqualTypeOf<string>();
  expectTypeOf<VerifiedSession['emailVerified']>().toEqualTypeOf<boolean>();
  expectTypeOf<VerifiedSession['expiresAt']>().toEqualTypeOf<Date>();
  expectTypeOf<VerifiedSession['claims']>().toEqualTypeOf<Record<string, unknown>>();
});

test('the wire records use ISO strings and the banExpiresAt field name', () => {
  expectTypeOf<UserRecord['banExpiresAt']>().toEqualTypeOf<string | null>();
  expectTypeOf<UserRecord['banned']>().toEqualTypeOf<boolean>();
  expectTypeOf<UserRecord['createdAt']>().toEqualTypeOf<string>();
  expectTypeOf<SessionRecord['expiresAt']>().toEqualTypeOf<string>();
  // The bearer token never rides the wire record.
  expectTypeOf<SessionRecord>().not.toHaveProperty('token');
});

test('the module ports wire into their consumer slots; a wrong-kind port is rejected', () => {
  module('root', {}, ({ provision }) => {
    const db = provision(
      postgres({
        name: 'database',
        contract: dataContract(packContractJson),
        config: './prisma.config.ts',
        targetRef: '@contract',
      }),
      { id: 'database' },
    );
    const mail = provision(mailProvider(), { id: 'mail' });
    const identity = provision(auth(), {
      id: 'auth',
      deps: { db, email: mail.send },
      input: { baseUrl: serviceOrigin('root.app') },
    });
    provision(
      compute({
        name: 'app',
        deps: {
          authApi: rawHttp(),
          authProxy: authProxy(),
          verifier: jwtVerifier(),
          session: rpc(authSessionContract),
        },
        build,
      }),
      {
        id: 'app',
        deps: {
          authApi: identity.api,
          authProxy: identity.api,
          verifier: identity.api,
          session: identity.session,
        },
      },
    );
    return {};
  });

  // A postgres port does not satisfy the api port's raw HTTP slot.
  expectTypeOf<RefPort<typeof rawPostgresContract>>().not.toExtend<
    RefPort<typeof rawHttpContract>
  >();
});

test('the admin client types createUser and setEmailVerified', () => {
  type Admin = Client<typeof authAdminContract>;
  expectTypeOf<Parameters<Admin['createUser']>[0]>().toEqualTypeOf<{
    email: string;
    name: string;
    password?: string;
    emailVerified?: boolean;
  }>();
  expectTypeOf<Awaited<ReturnType<Admin['createUser']>>>().toEqualTypeOf<{ user: UserRecord }>();
  expectTypeOf<Parameters<Admin['setEmailVerified']>[0]>().toEqualTypeOf<{
    userId: string;
    emailVerified: boolean;
  }>();
  expectTypeOf<Awaited<ReturnType<Admin['setEmailVerified']>>>().toEqualTypeOf<{
    user: UserRecord | null;
  }>();
});

test("auth() accepts signUp: 'open' | 'closed' and nothing else", () => {
  auth({ signUp: 'closed' });
  auth({ signUp: 'open' });
  // @ts-expect-error — only the two literals are accepted.
  auth({ signUp: 'invite-only' });
});

test('auth() takes baseUrl as serviceOrigin(), a root input field or a literal, and nothing else', () => {
  appRoot('root', { input: type({ AUTH_BASE_URL: 'string' }) }, ({ input, provision }) => {
    const db = provision(
      postgres({
        name: 'database',
        contract: dataContract(packContractJson),
        config: './prisma.config.ts',
        targetRef: '@contract',
      }),
      { id: 'database' },
    );
    const mail = provision(mailProvider(), { id: 'mail' });
    const deps = { db, email: mail.send };
    provision(auth(), { id: 'origin', deps, input: { baseUrl: serviceOrigin('root.app') } });
    provision(auth(), { id: 'rootInput', deps, input: { baseUrl: input.AUTH_BASE_URL } });
    provision(auth(), { id: 'literal', deps, input: { baseUrl: 'https://app.example' } });
    // @ts-expect-error baseUrl is a string
    provision(auth(), { id: 'number', deps, input: { baseUrl: 4 } });
    provision(auth(), {
      id: 'retired',
      deps,
      input: { baseUrl: 'https://app.example' },
      // @ts-expect-error a module takes no params map
      params: { baseUrl: input.AUTH_BASE_URL },
    });
  });
});
