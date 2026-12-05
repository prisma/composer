import { describe, expect, spyOn, test } from 'bun:test';
import type { LocateContainerInput } from '@internal/core/config';
import type { ManagementApiClient } from '@internal/lowering';
import {
  containerDescriptor,
  isPrismaCloudContainer,
  PrismaCloudContainer,
  prismaCloudContainerOf,
} from '../container.ts';

interface FakeProject {
  id: string;
  name: string;
  createdAt: string;
  workspace: { id: string };
}

interface FakeBranch {
  id: string;
  gitName: string;
  isDefault: boolean;
  createdAt: string;
}

interface FakeState {
  projects: FakeProject[];
  branches: Record<string, FakeBranch[]>;
  projectCreateCalls: number;
  projectCreateBodies: Array<Record<string, unknown>>;
  branchCreateCalls: number;
  deleteBranchCalls: string[];
  /** Overrides the DELETE response status — defaults to a 204 success. */
  deleteBranchResponseStatus?: number;
  deleteProjectCalls: string[];
  /** Overrides the DELETE response status — defaults to a 204 success. */
  deleteProjectResponseStatus?: number;
  /** What the Project still holds when its removal is considered — defaults to nothing. */
  liveResources?: {
    apps?: FakeLiveResource[];
    databases?: FakeLiveResource[];
    buckets?: FakeLiveResource[];
  };
  /** Overrides the status of the three resource listings — defaults to a 200 success. */
  listResourcesResponseStatus?: number;
}

interface FakeLiveResource {
  id: string;
  name: string;
  logicalId: string | null;
}

const newFakeState = (overrides: Partial<FakeState> = {}): FakeState => ({
  projects: [],
  branches: {},
  projectCreateCalls: 0,
  projectCreateBodies: [],
  branchCreateCalls: 0,
  deleteBranchCalls: [],
  deleteProjectCalls: [],
  ...overrides,
});

const okResponse = <T>(data: T, status = 200) => ({
  data,
  error: undefined,
  response: new Response(null, { status }),
});

const errorResponse = (status: number) => ({
  data: undefined,
  error: { message: 'stubbed failure' },
  response: new Response(null, { status }),
});

/** A stubbed `ManagementApiClient` covering `/v1/projects`, `/v1/projects/{projectId}/branches` and the three resource listings — everything `resolveContainer` and the Project removal call. */
const fakeClient = (state: FakeState): ManagementApiClient => {
  const GET = (
    path: string,
    init: { params?: { path?: Record<string, string>; query?: Record<string, string> } } = {},
  ) => {
    if (path === '/v1/projects') {
      return Promise.resolve(
        okResponse({ data: state.projects, pagination: { nextCursor: null, hasMore: false } }),
      );
    }
    if (path === '/v1/projects/{projectId}/branches') {
      const projectId = init.params?.path?.['projectId'] ?? '';
      const gitName = init.params?.query?.['gitName'];
      const all = state.branches[projectId] ?? [];
      const data = gitName === undefined ? all : all.filter((b) => b.gitName === gitName);
      return Promise.resolve(
        okResponse({ data, pagination: { nextCursor: null, hasMore: false } }),
      );
    }
    if (path === '/v1/apps' || path === '/v1/databases' || path === '/v1/buckets') {
      const status = state.listResourcesResponseStatus ?? 200;
      if (status >= 400) return Promise.resolve(errorResponse(status));
      const kind =
        path === '/v1/apps' ? 'apps' : path === '/v1/databases' ? 'databases' : 'buckets';
      return Promise.resolve(
        okResponse({
          data: state.liveResources?.[kind] ?? [],
          pagination: { nextCursor: null, hasMore: false },
        }),
      );
    }
    throw new Error(`fakeClient: unexpected GET ${path}`);
  };

  const POST = (
    path: string,
    init: { params?: { path?: Record<string, string> }; body?: Record<string, unknown> } = {},
  ) => {
    if (path === '/v1/projects') {
      state.projectCreateCalls++;
      state.projectCreateBodies.push(init.body ?? {});
      const id = `proj-${state.projectCreateCalls}`;
      const project: FakeProject = {
        id,
        name: String(init.body?.['name']),
        createdAt: new Date(state.projectCreateCalls).toISOString(),
        workspace: { id: String(init.body?.['workspaceId']) },
      };
      state.projects.push(project);
      // The platform creates every Project with its default Branch.
      state.branches[id] = [
        { id: `br-default-${id}`, gitName: 'main', isDefault: true, createdAt: project.createdAt },
      ];
      return Promise.resolve(okResponse({ data: project }, 201));
    }
    if (path === '/v1/projects/{projectId}/branches') {
      const projectId = init.params?.path?.['projectId'] ?? '';
      const gitName = String(init.body?.['gitName']);
      state.branchCreateCalls++;
      const branch: FakeBranch = {
        id: `br-${projectId}-${state.branchCreateCalls}`,
        gitName,
        isDefault: (state.branches[projectId] ?? []).length === 0,
        createdAt: new Date().toISOString(),
      };
      state.branches[projectId] = [...(state.branches[projectId] ?? []), branch];
      return Promise.resolve(okResponse({ data: branch }, 201));
    }
    throw new Error(`fakeClient: unexpected POST ${path}`);
  };

  const DELETE = (path: string, init: { params?: { path?: Record<string, string> } } = {}) => {
    if (path === '/v1/branches/{branchId}') {
      const branchId = init.params?.path?.['branchId'] ?? '';
      state.deleteBranchCalls.push(branchId);
      const status = state.deleteBranchResponseStatus ?? 204;
      return Promise.resolve(
        status >= 400
          ? errorResponse(status)
          : { data: undefined, error: undefined, response: new Response(null, { status }) },
      );
    }
    if (path === '/v1/projects/{id}') {
      const id = init.params?.path?.['id'] ?? '';
      state.deleteProjectCalls.push(id);
      const status = state.deleteProjectResponseStatus ?? 204;
      return Promise.resolve(
        status >= 400
          ? errorResponse(status)
          : { data: undefined, error: undefined, response: new Response(null, { status }) },
      );
    }
    throw new Error(`fakeClient: unexpected DELETE ${path}`);
  };

  // biome-ignore lint/suspicious/noExplicitAny: test stub — see the doc comment above.
  return { GET, POST, DELETE } as any as ManagementApiClient;
};

/** Sets env vars for the duration of `fn`, restoring whatever was there before. */
async function withEnv<T>(
  values: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const baseEnv = { PRISMA_WORKSPACE_ID: 'ws-1', PRISMA_SERVICE_TOKEN: 'tok' };

describe('containerDescriptor().ensure()', () => {
  test('missing PRISMA_WORKSPACE_ID throws naming the variable', async () => {
    await withEnv({ PRISMA_WORKSPACE_ID: undefined, PRISMA_SERVICE_TOKEN: 'tok' }, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(newFakeState()) });
      await expect(
        descriptor.ensure({ appName: 'storefront', environment: 'production' }),
      ).rejects.toThrow(/PRISMA_WORKSPACE_ID is required/);
    });
  });

  test('missing PRISMA_SERVICE_TOKEN (no injected client) throws naming the variable', async () => {
    await withEnv({ PRISMA_WORKSPACE_ID: 'ws-1', PRISMA_SERVICE_TOKEN: undefined }, async () => {
      const descriptor = containerDescriptor();
      await expect(
        descriptor.ensure({ appName: 'storefront', environment: 'production' }),
      ).rejects.toThrow(/PRISMA_SERVICE_TOKEN is required/);
    });
  });

  test('creates the Project + Branch when absent, returning a PrismaCloudContainer', async () => {
    const state = newFakeState();

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({
        client: fakeClient(state),
        region: () => 'us-east-1',
      });
      const instance = await descriptor.ensure({ appName: 'storefront', environment: 'staging' });

      expect(isPrismaCloudContainer(instance)).toBe(true);
      expect(instance.projectId).toBe('proj-1');
      expect(instance.branchId).toBe('br-proj-1-1');
      expect(instance.alchemyStage).toBe('br-proj-1-1');
      expect(state.projectCreateCalls).toBe(1);
      expect(state.projectCreateBodies[0]?.['region']).toBe('us-east-1');
      expect(state.branchCreateCalls).toBe(1);
    });
  });

  test("production resolves the project's default Branch id as alchemyStage, creating no Branch", async () => {
    const state = newFakeState();

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({
        client: fakeClient(state),
        region: () => 'us-east-1',
      });
      const instance = await descriptor.ensure({
        appName: 'storefront',
        environment: 'production',
      });

      expect(instance.projectId).toBe('proj-1');
      expect(instance.branchId).toBeUndefined();
      expect(instance.defaultBranchId).toBe('br-default-proj-1');
      expect(instance.alchemyStage).toBe('br-default-proj-1');
      expect(state.projectCreateBodies[0]?.['region']).toBe('us-east-1');
      expect(state.branchCreateCalls).toBe(0);
    });
  });

  test('a platform-returned default Branch id that fails Alchemy’s stage pattern is rejected naming the id', async () => {
    const state = newFakeState({
      projects: [
        {
          id: 'proj-1',
          name: 'storefront',
          createdAt: new Date(1).toISOString(),
          workspace: { id: 'ws-1' },
        },
      ],
      branches: {
        'proj-1': [
          {
            id: 'br?bad id',
            gitName: 'main',
            isDefault: true,
            createdAt: new Date(1).toISOString(),
          },
        ],
      },
    });

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      await expect(
        descriptor.ensure({ appName: 'storefront', environment: 'production' }),
      ).rejects.toThrow(/"br\?bad id" does not match Alchemy's stage pattern/);
    });
  });

  test('adopts an existing Project + Branch without creating', async () => {
    const state = newFakeState({
      projects: [
        {
          id: 'proj-1',
          name: 'storefront',
          createdAt: new Date(1).toISOString(),
          workspace: { id: 'ws-1' },
        },
      ],
      branches: {
        'proj-1': [
          {
            id: 'br-existing',
            gitName: 'staging',
            isDefault: false,
            createdAt: new Date(1).toISOString(),
          },
        ],
      },
    });

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      const instance = await descriptor.ensure({ appName: 'storefront', environment: 'staging' });

      expect(instance.projectId).toBe('proj-1');
      expect(instance.branchId).toBe('br-existing');
      expect(state.projectCreateCalls).toBe(0);
      expect(state.branchCreateCalls).toBe(0);
    });
  });

  test('a Management API failure throws the resolving-containers message', async () => {
    // A GET whose response carries an `error` fails `call()` with a
    // PrismaApiError, which `ensure` translates to the operator-facing text.
    const failingClient: ManagementApiClient = {
      GET: () =>
        Promise.resolve({
          data: undefined,
          error: { message: 'boom' },
          response: new Response(null, { status: 500 }),
        }),
    } as unknown as ManagementApiClient;

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: failingClient });
      await expect(
        descriptor.ensure({ appName: 'storefront', environment: 'production' }),
      ).rejects.toThrow(/Prisma Management API error resolving containers/);
    });
  });
});

describe('a supplied client and PRISMA_API_URL', () => {
  const urls = (apiUrl: string | undefined) => ({
    PRISMA_API_URL: apiUrl,
    PRISMA_MANAGEMENT_API_URL: 'https://api.staging.test',
  });

  test('naming another host than the client, ensure and locate fail with a structured error before any request', async () => {
    const state = newFakeState();
    await withEnv(urls('https://api.prisma.io'), async () => {
      const descriptor = containerDescriptor();
      const credentials = { workspaceId: 'ws-1', client: fakeClient(state) };
      for (const call of [
        () => descriptor.ensure({ appName: 'storefront', environment: 'staging' }, credentials),
        () => descriptor.locate({ appName: 'storefront', environment: 'staging' }, credentials),
      ]) {
        const error = await call().then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error).toMatchObject({
          code: 'DEPLOY.MANAGEMENT_API_URL_CONFLICT',
          message: expect.stringContaining('https://api.staging.test'),
          fix: expect.stringContaining('PRISMA_MANAGEMENT_API_URL'),
        });
      }
      expect(state.projectCreateCalls).toBe(0);
    });
  });

  test("naming the client's own host, ensure proceeds", async () => {
    const state = newFakeState();
    await withEnv(urls('https://api.staging.test/'), async () => {
      const instance = await containerDescriptor({ region: () => 'us-east-1' }).ensure(
        { appName: 'storefront', environment: 'staging' },
        { workspaceId: 'ws-1', client: fakeClient(state) },
      );
      expect(instance.projectId).toBe('proj-1');
    });
  });
});

describe("the container lookup identifies Composer on the caller's client", () => {
  test('every request ensure makes carries x-prisma-client-name: composer', async () => {
    const state = newFakeState();
    const fake = fakeClient(state);
    const headersSeen: unknown[] = [];
    const caller = new Proxy(fake, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const init = args[args.length - 1];
          headersSeen.push(
            typeof init === 'object' && init !== null ? Reflect.get(init, 'headers') : undefined,
          );
          return Reflect.apply(value, target, args);
        };
      },
    });

    await withEnv({ PRISMA_API_URL: undefined, PRISMA_MANAGEMENT_API_URL: undefined }, () =>
      containerDescriptor({ region: () => 'us-east-1' }).ensure(
        { appName: 'storefront', environment: 'staging' },
        { workspaceId: 'ws-1', client: caller },
      ),
    );

    expect(headersSeen.length).toBeGreaterThan(0);
    for (const headers of headersSeen) {
      expect(headers).toMatchObject({ 'x-prisma-client-name': 'composer' });
    }
  });
});

describe('a request from an older CLI, with no environment name', () => {
  const olderInput = { appName: 'storefront', stage: 'staging' } as unknown as LocateContainerInput;

  test.each(['ensure', 'locate'] as const)(
    '%s refuses it before calling the platform',
    async (op) => {
      const state = newFakeState();
      await withEnv(baseEnv, async () => {
        const descriptor = containerDescriptor({ client: fakeClient(state) });
        await expect(descriptor[op](olderInput)).rejects.toThrow(
          /names no environment\. The Composer running it is probably older than this extension\. Use the same Composer version for both\./,
        );
        expect(state.projectCreateCalls).toBe(0);
        expect(state.branchCreateCalls).toBe(0);
      });
    },
  );
});

describe('a name whose Branch is the default Branch', () => {
  const withDefaultBranchMain = () =>
    newFakeState({
      projects: [
        {
          id: 'proj-1',
          name: 'storefront',
          createdAt: new Date(1).toISOString(),
          workspace: { id: 'ws-1' },
        },
      ],
      branches: {
        'proj-1': [
          {
            id: 'br-default',
            gitName: 'main',
            isDefault: true,
            createdAt: new Date(1).toISOString(),
          },
        ],
      },
    });

  test('ensure refuses it, saying that Branch is production', async () => {
    const state = withDefaultBranchMain();
    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      await expect(
        descriptor.ensure({ appName: 'storefront', environment: 'main' }),
      ).rejects.toThrow(/that Branch is production\. Use the environment production for it/);
      expect(state.branchCreateCalls).toBe(0);
    });
  });

  test('locate refuses it, so destroy never tears production down under another name', async () => {
    const state = withDefaultBranchMain();
    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      await expect(
        descriptor.locate({ appName: 'storefront', environment: 'main' }),
      ).rejects.toThrow(/Use the environment production for it/);
    });
  });
});

describe('containerDescriptor().locate()', () => {
  test('nothing deployed for the app at all resolves to undefined (production)', async () => {
    const state = newFakeState();

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      const instance = await descriptor.locate({
        appName: 'storefront',
        environment: 'production',
      });

      expect(instance).toBeUndefined();
      expect(state.projectCreateCalls).toBe(0);
    });
  });

  test('a Project with no matching Branch resolves to undefined', async () => {
    const state = newFakeState({
      projects: [
        {
          id: 'proj-1',
          name: 'storefront',
          createdAt: new Date(1).toISOString(),
          workspace: { id: 'ws-1' },
        },
      ],
    });

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      const instance = await descriptor.locate({ appName: 'storefront', environment: 'staging' });

      expect(instance).toBeUndefined();
      expect(state.branchCreateCalls).toBe(0);
    });
  });

  test('a seeded workspace resolves ids and creates nothing', async () => {
    const state = newFakeState({
      projects: [
        {
          id: 'proj-1',
          name: 'storefront',
          createdAt: new Date(1).toISOString(),
          workspace: { id: 'ws-1' },
        },
      ],
      branches: {
        'proj-1': [
          {
            id: 'br-existing',
            gitName: 'staging',
            isDefault: false,
            createdAt: new Date(1).toISOString(),
          },
        ],
      },
    });

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      const instance = await descriptor.locate({ appName: 'storefront', environment: 'staging' });

      expect(instance?.projectId).toBe('proj-1');
      expect(instance?.branchId).toBe('br-existing');
      expect(instance?.alchemyStage).toBe('br-existing');
      expect(state.projectCreateCalls).toBe(0);
      expect(state.branchCreateCalls).toBe(0);
    });
  });

  test('a located production container carries the default Branch id as alchemyStage', async () => {
    const state = newFakeState({
      projects: [
        {
          id: 'proj-1',
          name: 'storefront',
          createdAt: new Date(1).toISOString(),
          workspace: { id: 'ws-1' },
        },
      ],
      branches: {
        'proj-1': [
          {
            id: 'br-default',
            gitName: 'main',
            isDefault: true,
            createdAt: new Date(1).toISOString(),
          },
        ],
      },
    });

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      const instance = await descriptor.locate({
        appName: 'storefront',
        environment: 'production',
      });

      expect(instance?.branchId).toBeUndefined();
      expect(instance?.defaultBranchId).toBe('br-default');
      expect(instance?.alchemyStage).toBe('br-default');
      expect(state.projectCreateCalls).toBe(0);
      expect(state.branchCreateCalls).toBe(0);
    });
  });
});

describe('containerDescriptor().remove()', () => {
  test("a named environment's instance deletes its Branch", async () => {
    const state = newFakeState();
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'staging' },
      'proj-1',
      'br-1',
    );

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      await descriptor.remove(instance);

      expect(state.deleteBranchCalls).toEqual(['br-1']);
    });
  });

  test("a named environment's Branch delete tolerates a 404 (already gone)", async () => {
    const state = newFakeState({ deleteBranchResponseStatus: 404 });
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'staging' },
      'proj-1',
      'br-1',
    );

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      await descriptor.remove(instance);

      expect(state.deleteBranchCalls).toEqual(['br-1']);
    });
  });

  test('a refused Branch delete (live members, or the production Branch) throws', async () => {
    const state = newFakeState({ deleteBranchResponseStatus: 409 });
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'staging' },
      'proj-1',
      'br-1',
    );

    await withEnv(baseEnv, async () => {
      const descriptor = containerDescriptor({ client: fakeClient(state) });
      await expect(descriptor.remove(instance)).rejects.toThrow(
        /Failed to delete the environment's Branch/,
      );
    });
  });

  test('a production instance removes the Project (logged), does not throw', async () => {
    const state = newFakeState();
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'production' },
      'proj-1',
      undefined,
    );
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    try {
      await withEnv(baseEnv, async () => {
        const descriptor = containerDescriptor({ client: fakeClient(state) });
        await descriptor.remove(instance);

        expect(state.deleteProjectCalls).toEqual(['proj-1']);
        expect(logSpy.mock.calls).toEqual([
          ['Removed the Project (proj-1) and every variable set on it.'],
        ]);
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  test('a Project that still holds a database keeps it — the Project is not deleted', async () => {
    const state = newFakeState({
      liveResources: { databases: [{ id: 'db-1', name: 'Development', logicalId: null }] },
    });
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'production' },
      'proj-1',
      undefined,
    );
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    try {
      await withEnv(baseEnv, async () => {
        const descriptor = containerDescriptor({ client: fakeClient(state) });
        await descriptor.remove(instance);

        expect(state.deleteProjectCalls).toEqual([]);
        const logged = logSpy.mock.calls.join(' ');
        expect(logged).toContain('Kept the Project (proj-1)');
        expect(logged).toContain('1 resource(s)');
        expect(logged).toContain('database "Development"');
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  test("a Project that still holds another environment's app or bucket is kept too", async () => {
    const state = newFakeState({
      liveResources: {
        apps: [{ id: 'app-1', name: 'app.web', logicalId: 'app.web' }],
        buckets: [{ id: 'bkt-1', name: 'uploads', logicalId: null }],
      },
    });
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'production' },
      'proj-1',
      undefined,
    );
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    try {
      await withEnv(baseEnv, async () => {
        const descriptor = containerDescriptor({ client: fakeClient(state) });
        await descriptor.remove(instance);

        expect(state.deleteProjectCalls).toEqual([]);
        const logged = logSpy.mock.calls.join(' ');
        expect(logged).toContain('app "app.web"');
        expect(logged).toContain('bucket "uploads"');
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  test('a listing that fails keeps the Project — nothing is deleted on an unknown answer', async () => {
    const state = newFakeState({ listResourcesResponseStatus: 500 });
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'production' },
      'proj-1',
      undefined,
    );
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await withEnv(baseEnv, async () => {
        const descriptor = containerDescriptor({ client: fakeClient(state) });
        await descriptor.remove(instance);

        expect(state.deleteProjectCalls).toEqual([]);
        expect(warnSpy.mock.calls.join(' ')).toContain('Could not remove the Project');
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a 400 from the Project delete keeps the Project, prints the reason the platform gave, and does not throw', async () => {
    const state = newFakeState({ deleteProjectResponseStatus: 400 });
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'production' },
      'proj-1',
      undefined,
    );
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    try {
      await withEnv(baseEnv, async () => {
        const descriptor = containerDescriptor({ client: fakeClient(state) });
        await descriptor.remove(instance);

        const logged = logSpy.mock.calls.join(' ');
        expect(logged).toContain('Kept the Project');
        expect(logged).toContain('stubbed failure');
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  test('any other Project delete API error warns and does not throw', async () => {
    const state = newFakeState({ deleteProjectResponseStatus: 500 });
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'production' },
      'proj-1',
      undefined,
    );
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await withEnv(baseEnv, async () => {
        const descriptor = containerDescriptor({ client: fakeClient(state) });
        await descriptor.remove(instance);

        expect(warnSpy.mock.calls.join(' ')).toContain('Could not remove the Project');
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a production Project removal without a token (no injected client) warns and does not throw', async () => {
    const instance = new PrismaCloudContainer(
      { appName: 'app', environment: 'production' },
      'proj-1',
      undefined,
    );
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await withEnv({ PRISMA_WORKSPACE_ID: 'ws-1', PRISMA_SERVICE_TOKEN: undefined }, async () => {
        const descriptor = containerDescriptor();
        await expect(descriptor.remove(instance)).resolves.toBeUndefined();
        expect(warnSpy.mock.calls.join(' ')).toContain('PRISMA_SERVICE_TOKEN');
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('serialize() and deserialize() round trip', () => {
  test("a named environment's instance round-trips through JSON", () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'staging' },
      'proj-1',
      'br-1',
    );
    const descriptor = containerDescriptor();

    const restored = descriptor.deserialize(instance.serialize());

    expect(isPrismaCloudContainer(restored)).toBe(true);
    expect(restored.input).toEqual({ appName: 'shop', environment: 'staging' });
    expect(restored.projectId).toBe('proj-1');
    expect(restored.branchId).toBe('br-1');
  });

  test('a production instance round-trips with branchId absent', () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'production' },
      'proj-1',
      undefined,
    );
    const descriptor = containerDescriptor();

    const restored = descriptor.deserialize(instance.serialize());

    expect(restored.input).toEqual({ appName: 'shop', environment: 'production' });
    expect(restored.branchId).toBeUndefined();
  });

  test('a production instance round-trips its defaultBranchId and alchemyStage', () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'production' },
      'proj-1',
      undefined,
      'br-default',
    );
    const descriptor = containerDescriptor();

    const restored = descriptor.deserialize(instance.serialize());

    expect(restored.defaultBranchId).toBe('br-default');
    expect(restored.alchemyStage).toBe('br-default');
  });

  test('a branchless (dev-shaped) instance round-trips its declaration; absence reads as false', () => {
    const descriptor = containerDescriptor();
    const branchless = new PrismaCloudContainer(
      { appName: 'shop', environment: 'dev' },
      'local',
      undefined,
      undefined,
      true,
    );

    expect(descriptor.deserialize(branchless.serialize()).branchless).toBe(true);
    const legacyPayload = JSON.stringify({
      input: { appName: 'shop', environment: 'production' },
      projectId: 'proj-1',
      defaultBranchId: 'br-default',
    });
    expect(descriptor.deserialize(legacyPayload).branchless).toBe(false);
  });

  test("a named environment's alchemyStage survives the round trip", () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'staging' },
      'proj-1',
      'br-1',
    );
    const descriptor = containerDescriptor();

    expect(descriptor.deserialize(instance.serialize()).alchemyStage).toBe('br-1');
  });

  test('serialize() never emits an empty string', () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'production' },
      'proj-1',
      undefined,
    );
    expect(instance.serialize().length).toBeGreaterThan(0);
  });

  test.each([
    ['not JSON', 'not-json-at-all'],
    ['not an object', '"a string"'],
    ['missing input', JSON.stringify({ projectId: 'p' })],
    ['input.appName not a string', JSON.stringify({ input: { appName: 42 }, projectId: 'p' })],
    [
      'input.environment not a string',
      JSON.stringify({ input: { appName: 'a', environment: 42 }, projectId: 'p' }),
    ],
    ['input.environment missing', JSON.stringify({ input: { appName: 'a' }, projectId: 'p' })],
    ['missing projectId', JSON.stringify({ input: { appName: 'a', environment: 'production' } })],
    [
      'branchId not a string or absent',
      JSON.stringify({
        input: { appName: 'a', environment: 'production' },
        projectId: 'p',
        branchId: 42,
      }),
    ],
    [
      'defaultBranchId not a string or absent',
      JSON.stringify({
        input: { appName: 'a', environment: 'production' },
        projectId: 'p',
        defaultBranchId: 42,
      }),
    ],
    [
      'branchless not a boolean or absent',
      JSON.stringify({
        input: { appName: 'a', environment: 'production' },
        projectId: 'p',
        branchless: 'yes',
      }),
    ],
  ])('rejects an invalid payload: %s', (_label, payload) => {
    const descriptor = containerDescriptor();
    expect(() => descriptor.deserialize(payload)).toThrow(/container transport payload/);
  });
});

describe('alchemyStage — the Alchemy stage pattern assertion', () => {
  test('a dev-shaped container (no Branch at all) has no alchemyStage', () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'dev' },
      'local',
      undefined,
    );
    expect(instance.alchemyStage).toBeUndefined();
  });

  test('a Branch id violating the pattern is rejected at construction, naming the id', () => {
    expect(
      () =>
        new PrismaCloudContainer({ appName: 'shop', environment: 'staging' }, 'proj-1', 'br/bad'),
    ).toThrow(/"br\/bad" does not match Alchemy's stage pattern/);
  });

  test('a default Branch id violating the pattern is rejected the same way', () => {
    expect(
      () =>
        new PrismaCloudContainer(
          { appName: 'shop', environment: 'production' },
          'proj-1',
          undefined,
          '_leading',
        ),
    ).toThrow(/"_leading" does not match Alchemy's stage pattern/);
  });

  test('real-shaped br_ ids pass, case-insensitively', () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'staging' },
      'proj-1',
      'br_ABC123xyz',
    );
    expect(instance.alchemyStage).toBe('br_ABC123xyz');
  });
});

describe('prismaCloudContainerOf()', () => {
  test('narrows a resolved PrismaCloudContainer', () => {
    const instance = new PrismaCloudContainer(
      { appName: 'shop', environment: 'production' },
      'proj-1',
      undefined,
    );
    expect(prismaCloudContainerOf(instance)).toBe(instance);
  });

  test('throws, naming the missing descriptor run, on undefined', () => {
    expect(() => prismaCloudContainerOf(undefined)).toThrow(
      /the Prisma Cloud container was not resolved — the extension's container descriptor did not run/,
    );
  });
});
