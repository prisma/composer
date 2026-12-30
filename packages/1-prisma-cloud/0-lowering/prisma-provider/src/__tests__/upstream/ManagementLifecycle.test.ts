// Modified by Prisma: imports resolve in this copy, the tests of Branch and SourceRepository, which are not part of this copy, are removed, and the custom domain is under `example.test`, so the test does not wait for public DNS, and the custom domain fixture answers the service's RoutingUrls, which the delete reads; a live database keeps its region when the inherited one changes.
import type { App } from "../../App.ts";
import { PrismaApiError, PrismaClient } from "../../Client.ts";
import type { PrismaManagementClient } from "../../Client.ts";
import {
  CustomDomain as PrismaCustomDomain,
  CustomDomainProvider,
} from "../../CustomDomain.ts";
import { Database as PrismaDatabase, DatabaseProvider } from "../../Database.ts";
import {
  EnvironmentVariable as PrismaEnvironmentVariable,
  EnvironmentVariableProvider,
} from "../../EnvironmentVariable.ts";
import { Project as PrismaProject, ProjectProvider } from "../../Project.ts";
import type {
  CustomDomain as ApiCustomDomain,
  Database as ApiDatabase,
  DatabaseConnectionWithSecrets,
  Project as ApiProject,
} from "../../Types.ts";
import { expect, it } from "../alchemy-test.ts";
import * as Test from "../alchemy-test.ts";
import { Unowned } from "alchemy/AdoptPolicy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Output from "alchemy/Output";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { ResourceContext } from "alchemy/ResourceContext";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { recoverDatabaseConnectionSecrets } from "../../internal/DatabaseSecrets.ts";
import { resourceContext } from "./fixtures/ResourceContext.ts";
import {
  conflict,
  data,
  dispatchTo,
  type FakeManagementApi,
  json,
  makeFakeManagementApi,
  notFound,
  page,
  unhandled,
} from "./fixtures/FakeManagementApi.ts";
import { testStackContext } from "./fixtures/StackContext.ts";

const createdAt = "2026-01-01T00:00:00.000Z";

const liveProviderContext = Layer.succeed(AlchemyContext, {
  dotAlchemy: ".alchemy-test",
  dev: false,
  adopt: false,
});

class TestPrismaProviders extends Provider.ProviderCollection<TestPrismaProviders>()("Prisma") {}

const projectLayer = (fake: FakeManagementApi) =>
  Layer.effect(TestPrismaProviders, Provider.collection([PrismaProject])).pipe(
    Layer.provideMerge(ProjectProvider()),
    Layer.provide(liveProviderContext),
    Layer.provideMerge(fake.layer),
  );

/** Wire serializers for the in-memory cloud's Types.ts-shaped records. */
const toWireProject = (project: ApiProject) => ({ ...project, logicalId: null });

const toWireDatabase = (database: ApiDatabase) => database;

const toWireCreatedDatabase = (database: ApiDatabase) => ({
  ...database,
  apiKeys: [],
  connectionString: "postgres://direct",
  directConnection: { host: "db.prisma.test", user: "prisma", pass: "secret" },
});

const databaseLayer = (fake: FakeManagementApi) =>
  Layer.effect(TestPrismaProviders, Provider.collection([PrismaDatabase])).pipe(
    Layer.provideMerge(DatabaseProvider()),
    Layer.provide(liveProviderContext),
    Layer.provideMerge(fake.layer),
  );

/**
 * Serve the Management API from the same hermetic client-shaped handlers this
 * suite declares, for the resources that now call distilled operations.
 * `dispatchTo` maps each handler's result onto the wire (see the fixture).
 */
const clientBackedApi = (client: any) =>
  makeFakeManagementApi((request) => {
    // segments[0] is the "v1" prefix.
    const [head, id, tail] = request.pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .slice(1);
    const body = request.bodyJson as any;
    const query = Object.fromEntries(new URLSearchParams(request.search));
    const { call, callVoid, list } = dispatchTo(request);

    if (head === "projects") {
      if (id === undefined && request.method === "GET") {
        return call(client.listProjects, [], list);
      }
      if (tail === "branches" && request.method === "GET") {
        return call(client.listBranches, [id, query], list);
      }
      if (tail === "databases" && request.method === "GET") {
        return call(client.listProjectDatabases, [id, query], list);
      }
    }
    if (head === "services" && id === undefined && request.method === "GET") {
      return call(client.listApps, [query], list);
    }
    if (head === "environment-variables") {
      if (id === undefined) {
        return request.method === "GET"
          ? call(client.listEnvironmentVariables, [query], list)
          : call(client.createEnvironmentVariable, [body]);
      }
      if (request.method === "GET") {
        return call(client.getEnvironmentVariable, [id]);
      }
      if (request.method === "PATCH") {
        return call(client.updateEnvironmentVariable, [id, body]);
      }
      if (request.method === "DELETE") {
        return callVoid(client.deleteEnvironmentVariable, [id]);
      }
    }
    if (head === "source-repositories") {
      if (id === undefined) {
        return request.method === "GET"
          ? call(client.listSourceRepositories, [query], list)
          : call(client.createSourceRepository, [body]);
      }
      if (request.method === "GET") {
        return call(client.getSourceRepository, [id]);
      }
      if (request.method === "DELETE") {
        return callVoid(client.deleteSourceRepository, [id]);
      }
    }
    return unhandled(request);
  });

const environmentVariableLayer = (client: PrismaManagementClient) =>
  Layer.effect(TestPrismaProviders, Provider.collection([PrismaEnvironmentVariable])).pipe(
    Layer.provideMerge(EnvironmentVariableProvider()),
    Layer.provide(liveProviderContext),
    Layer.provideMerge(clientBackedApi(client).layer),
  );

const customDomainLayer = (client: PrismaManagementClient) =>
  Layer.effect(TestPrismaProviders, Provider.collection([PrismaCustomDomain])).pipe(
    Layer.provideMerge(CustomDomainProvider()),
    Layer.provideMerge(Layer.succeed(PrismaClient, client)),
    Layer.provide(liveProviderContext),
    Layer.provideMerge(
      makeFakeManagementApi((request) =>
        request.method === "GET" && /^\/v1\/services\/[^/]+\/urls$/.test(request.pathname)
          ? page([])
          : unhandled(request),
      ).layer,
    ),
  );

const apiProject = (
  id: string,
  name: string,
  defaultRegion: string | null = "us-east-1",
): ApiProject => ({
  id,
  type: "project",
  url: `https://api.prisma.test/v1/projects/${id}`,
  name,
  createdAt,
  defaultRegion,
  workspace: {
    id: "workspace-1",
    url: "https://api.prisma.test/v1/workspaces/workspace-1",
    name: "team",
  },
});

const apiConnection = (
  databaseId: string,
  connectionId = `connection-${databaseId}`,
): DatabaseConnectionWithSecrets => ({
  id: connectionId,
  type: "connection",
  url: `https://api.prisma.test/v1/connections/${connectionId}`,
  name: "default",
  createdAt,
  kind: "postgres",
  endpoints: {
    direct: {
      host: "db.prisma.test",
      port: 5432,
      connectionString: `postgres://user:password@db.prisma.test/${databaseId}`,
    },
    pooled: {
      host: "pool.prisma.test",
      port: 5432,
      connectionString: `postgres://user:password@pool.prisma.test/${databaseId}`,
    },
  },
  database: {
    id: databaseId,
    url: `https://api.prisma.test/v1/databases/${databaseId}`,
    name: databaseId,
  },
});

it.effect(
  "database credential recovery waits for a ready default connection",
  () => {
    const provisioning: ApiDatabase = {
      ...apiDatabase("database-provisioning", { projectId: "project-1", name: "provisioning" }),
      status: "provisioning",
      defaultConnectionId: null,
      connections: [],
    };
    const ready: ApiDatabase = {
      ...provisioning,
      status: "ready",
      defaultConnectionId: "connection-provisioning",
    };
    let reads = 0;
    let rotations = 0;
    const fake = makeFakeManagementApi((request) => {
      if (request.pathname.startsWith("/v1/databases/")) {
        return data(toWireDatabase(reads++ === 0 ? provisioning : ready));
      }
      if (request.pathname.endsWith("/rotate")) {
        rotations += 1;
        return data(apiConnection(ready.id, ready.defaultConnectionId!));
      }
      return unhandled(request);
    });

    return Effect.gen(function* () {
      const fiber = yield* recoverDatabaseConnectionSecrets(provisioning, {}).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
      const recovered = yield* Fiber.join(fiber);
      expect(recovered.database.status).toBe("ready");
      expect(recovered.database.defaultConnectionId).toBe("connection-provisioning");
      expect(Redacted.value(recovered.secrets.directConnectionString!)).toContain(ready.id);
      expect(rotations).toBe(1);
    }).pipe(Effect.provide(fake.layer), Effect.provide(TestClock.layer()));
  },
  { tags: ["unit", "provider:prisma", "provider:prisma:database", "local"] },
);

it.effect(
  "database credential recovery has a bounded status-rich timeout",
  () => {
    const provisioning: ApiDatabase = {
      ...apiDatabase("database-stuck", { projectId: "project-1", name: "stuck" }),
      status: "provisioning",
      defaultConnectionId: null,
      connections: [],
    };
    const fake = makeFakeManagementApi((request) => {
      if (request.pathname.startsWith("/v1/databases/")) {
        return data(toWireDatabase(provisioning));
      }
      if (request.pathname.endsWith("/rotate")) {
        throw new Error("must not rotate while provisioning");
      }
      return unhandled(request);
    });

    return Effect.gen(function* () {
      const fiber = yield* recoverDatabaseConnectionSecrets(provisioning, {}).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 minute");
      const result = yield* Fiber.join(fiber);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("database-stuck");
        expect(String(result.failure)).toContain("provisioning");
        expect(String(result.failure)).toContain("defaultConnectionId 'null'");
      }
    }).pipe(Effect.provide(fake.layer), Effect.provide(TestClock.layer()));
  },
  { tags: ["unit", "provider:prisma", "provider:prisma:database", "local"] },
);

const makeProjectCloud = (initial: ApiProject[] = []) => {
  const projects = new Map(initial.map((project) => [project.id, project]));
  const databases = new Map<string, ApiDatabase>();
  const calls: Array<[string, unknown?]> = [];
  let nextId = initial.length + 1;
  let nextDatabaseId = 1;
  let conflictNextProjectDatabaseCreate = false;
  let staleNextProjectDatabaseObservation = false;
  let staleProjectReads = 0;
  let staleProjectDefaultRegion: string | null = null;
  let staleDatabaseLists = 0;
  let staleDatabases: ApiDatabase[] = [];

  const currentProject = (project: ApiProject) => {
    const database = Array.from(databases.values()).find(
      (database) => database.project.id === project.id && database.isDefault,
    );
    return { ...project, defaultRegion: database?.region?.id ?? null };
  };

  const makeDatabase = (
    project: ApiProject,
    input: { region?: string; isDefault?: boolean },
  ): ApiDatabase => {
    if (input.isDefault) {
      for (const [id, database] of databases) {
        if (database.project.id === project.id && database.isDefault) {
          databases.set(id, { ...database, isDefault: false });
        }
      }
    }
    const id = `project-database-${nextDatabaseId++}`;
    const database: ApiDatabase = {
      id,
      type: "database",
      url: `https://api.prisma.test/v1/databases/${id}`,
      name: project.name,
      status: "ready",
      createdAt,
      isDefault: input.isDefault ?? false,
      defaultConnectionId: `connection-${id}`,
      connections: [apiConnection(id)],
      project: { id: project.id, url: project.url, name: project.name },
      region: { id: input.region ?? "us-east-1", name: input.region ?? "us-east-1" },
      source: { type: "empty" },
      branchId: null,
    };
    databases.set(id, database);
    return database;
  };

  // The same in-memory cloud, served over the wire for the resources that
  // call distilled operations instead of the client above.
  const fake = makeFakeManagementApi((request) => {
    const segments = request.pathname.split("/").filter((s) => s.length > 0);

    if (request.pathname === "/v1/services" && request.method === "GET") {
      calls.push(["listApps", Object.fromEntries(new URLSearchParams(request.search))]);
      return page([]);
    }

    if (request.pathname === "/v1/projects" && request.method === "GET") {
      calls.push(["listProjects"]);
      return page(Array.from(projects.values()).map(currentProject).map(toWireProject));
    }

    if (request.pathname === "/v1/projects" && request.method === "POST") {
      const input = request.bodyJson as {
        name?: string;
        region?: string;
        createDatabase?: boolean;
      };
      calls.push(["createProject", input]);
      const id = `project-${nextId++}`;
      const project = apiProject(id, input.name ?? `project-${id}`, null);
      projects.set(id, project);
      const database =
        input.createDatabase === false
          ? null
          : makeDatabase(project, { region: input.region, isDefault: true });
      return data(
        {
          ...toWireProject(currentProject(project)),
          database: database === null ? null : toWireCreatedDatabase(database),
        },
        { status: 201 },
      );
    }

    if (segments.length === 3 && segments[1] === "projects") {
      const id = segments[2]!;
      if (request.method === "GET") {
        calls.push(["getProject", id]);
        const stored = projects.get(id);
        const project = stored
          ? staleProjectReads > 0
            ? { ...currentProject(stored), defaultRegion: staleProjectDefaultRegion }
            : currentProject(stored)
          : undefined;
        if (staleProjectReads > 0) staleProjectReads -= 1;
        return project === undefined ? notFound("not found") : data(toWireProject(project));
      }
      if (request.method === "PATCH") {
        const input = request.bodyJson as { name?: string; settings?: Record<string, unknown> };
        calls.push(["updateProject", { id, input }]);
        const project = projects.get(id)!;
        const updated = { ...project, name: input.name ?? project.name };
        projects.set(id, updated);
        return data(toWireProject(currentProject(updated)));
      }
      if (request.method === "DELETE") {
        calls.push(["deleteProject", id]);
        projects.delete(id);
        for (const [databaseId, database] of databases) {
          if (database.project.id === id) databases.delete(databaseId);
        }
        return json(null, { status: 204 });
      }
    }

    if (segments.length === 4 && segments[1] === "projects" && segments[3] === "databases") {
      const projectId = segments[2]!;
      if (request.method === "GET") {
        calls.push(["listProjectDatabases", projectId]);
        if (staleDatabaseLists > 0) {
          staleDatabaseLists -= 1;
          return page(staleDatabases.map(toWireDatabase));
        }
        return page(
          Array.from(databases.values())
            .filter((database) => database.project.id === projectId)
            .map(toWireDatabase),
        );
      }
      if (request.method === "POST") {
        const input = request.bodyJson as { region?: string; isDefault?: boolean };
        calls.push(["createProjectDatabase", { projectId, input }]);
        if (conflictNextProjectDatabaseCreate) {
          conflictNextProjectDatabaseCreate = false;
          return conflict("default database promotion in progress");
        }
        const previousDefault = Array.from(databases.values()).find(
          (database) => database.project.id === projectId && database.isDefault,
        );
        const created = makeDatabase(projects.get(projectId)!, input);
        if (staleNextProjectDatabaseObservation) {
          staleNextProjectDatabaseObservation = false;
          staleProjectReads = 1;
          staleProjectDefaultRegion = previousDefault?.region?.id ?? null;
          staleDatabaseLists = 1;
          staleDatabases = Array.from(databases.values())
            .filter((database) => database.project.id === projectId)
            .map((database) => ({ ...database, isDefault: database.id === previousDefault?.id }));
        }
        return data(toWireCreatedDatabase(created), { status: 201 });
      }
    }

    if (segments.length === 3 && segments[1] === "databases") {
      const id = segments[2]!;
      if (request.method === "GET") {
        calls.push(["getDatabase", id]);
        const database = databases.get(id);
        return database === undefined ? notFound("not found") : data(toWireDatabase(database));
      }
      if (request.method === "DELETE") {
        calls.push(["deleteDatabase", id]);
        databases.delete(id);
        return json(null, { status: 204 });
      }
    }

    if (
      segments.length === 4 &&
      segments[1] === "connections" &&
      segments[3] === "rotate" &&
      request.method === "POST"
    ) {
      const id = segments[2]!;
      calls.push(["rotateConnection", id]);
      const database = Array.from(databases.values()).find(
        (candidate) => candidate.defaultConnectionId === id,
      )!;
      return data(apiConnection(database.id, id));
    }

    return unhandled(request);
  });

  return {
    fake,
    calls,
    databases,
    projects,
    conflictNextProjectDatabaseCreate: () => {
      conflictNextProjectDatabaseCreate = true;
    },
    staleNextProjectDatabaseObservation: () => {
      staleNextProjectDatabaseObservation = true;
    },
  };
};

const foreignProject = apiProject("project-foreign", "app");
const refusalCloud = makeProjectCloud([foreignProject]);
const refusal = Test.make({ providers: projectLayer(refusalCloud.fake) });

refusal.test.provider(
  "Plan refuses cold adoption of a foreign Prisma project",
  (stack) =>
    Effect.gen(function* () {
      refusalCloud.projects.clear();
      refusalCloud.projects.set(foreignProject.id, foreignProject);
      refusalCloud.calls.length = 0;
      yield* stack.destroy();

      const result = yield* stack
        .deploy(PrismaProject("Project", { name: "app", createDatabase: false }))
        .pipe(Effect.result);

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("Cannot adopt resource");
      }
      expect(refusalCloud.projects.get("project-foreign")?.name).toBe("app");
      expect(refusalCloud.calls.map(([operation]) => operation)).not.toContain("updateProject");

      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const generatedProjectRecoveryCloud = makeProjectCloud();
const generatedProjectRecovery = Test.make({
  providers: projectLayer(generatedProjectRecoveryCloud.fake),
});

generatedProjectRecovery.test.provider(
  "generated Project physical names recover as owned for the same instance",
  (stack) =>
    Effect.gen(function* () {
      generatedProjectRecoveryCloud.projects.clear();
      yield* stack.destroy();
      const instanceId = "00000000000000000000000000000000";
      const name = yield* createPhysicalName({ id: "Project" }).pipe(
        Effect.provideService(ResourceContext, resourceContext(instanceId)),
      );
      generatedProjectRecoveryCloud.projects.set(
        "project-generated",
        apiProject("project-generated", name, null),
      );
      const provider = yield* Provider.findProvider(PrismaProject);
      const observed = yield* provider.read!({
        id: "Project",
        instanceId,
        olds: { createDatabase: false },
        output: undefined,
      } as never).pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));

      expect(observed).toBeDefined();
      expect(Unowned.is(observed!)).toBe(false);
      expect((observed as PrismaProject["Attributes"]).projectName).toBe(name);
      generatedProjectRecoveryCloud.databases.set("database-new-default", {
        ...apiDatabase("database-new-default", {
          projectId: "project-generated",
          name: "new-default",
          isDefault: true,
        }),
        connections: [],
      });
      const staleSecret = Redacted.make("postgres://old-project-secret");
      const switched = yield* provider.read!({
        id: "Project",
        instanceId,
        olds: { createDatabase: true },
        output: {
          ...(observed as PrismaProject["Attributes"]),
          databaseId: "database-old-default",
          directConnectionString: staleSecret,
          pooledConnectionString: staleSecret,
          accelerateConnectionString: staleSecret,
          password: Redacted.make("old-password"),
        },
      } as never).pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));
      expect((switched as PrismaProject["Attributes"]).databaseId).toBe("database-new-default");
      expect((switched as PrismaProject["Attributes"]).directConnectionString).toBeUndefined();
      expect((switched as PrismaProject["Attributes"]).password).toBeUndefined();
      const cannotDropAdoptedDefault = yield* provider
        .reconcile({
          id: "Project",
          instanceId,
          news: { createDatabase: false },
          olds: undefined,
          output: switched,
          bindings: [],
        } as never)
        .pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)), Effect.result);
      expect(Result.isFailure(cannotDropAdoptedDefault)).toBe(true);
      if (Result.isFailure(cannotDropAdoptedDefault)) {
        expect(String(cannotDropAdoptedDefault.failure)).toContain("cannot be removed in place");
      }
      generatedProjectRecoveryCloud.calls.length = 0;
      const recoveredSecrets = yield* provider
        .reconcile({
          id: "Project",
          instanceId,
          news: { createDatabase: true },
          olds: { createDatabase: true },
          output: switched,
          bindings: [],
        } as never)
        .pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));
      expect(Redacted.value(recoveredSecrets.directConnectionString!)).toContain(
        "database-new-default",
      );
      expect(generatedProjectRecoveryCloud.calls).toContainEqual([
        "rotateConnection",
        "connection-database-new-default",
      ]);
      generatedProjectRecoveryCloud.projects.clear();
      generatedProjectRecoveryCloud.databases.clear();
      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const adoptionCloud = makeProjectCloud([foreignProject]);
const adoption = Test.make({ providers: projectLayer(adoptionCloud.fake), adopt: true });

adoption.test.provider(
  "Plan adopts explicitly and applies write-only project settings",
  (stack) =>
    Effect.gen(function* () {
      adoptionCloud.projects.clear();
      adoptionCloud.projects.set(foreignProject.id, foreignProject);
      adoptionCloud.calls.length = 0;
      yield* stack.destroy();

      const project = yield* stack.deploy(
        PrismaProject("Project", {
          name: "app",
          createDatabase: true,
          region: "us-east-1",
          settings: {},
        }),
      );

      expect(project.projectId).toBe("project-foreign");
      expect(adoptionCloud.calls).toContainEqual([
        "updateProject",
        { id: "project-foreign", input: { name: "app", settings: {} } },
      ]);

      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const replacementCloud = makeProjectCloud();
const replacement = Test.make({ providers: projectLayer(replacementCloud.fake) });

replacement.test.provider(
  "Apply refuses to replace a data-bearing default database for a region change",
  (stack) =>
    Effect.gen(function* () {
      replacementCloud.projects.clear();
      replacementCloud.calls.length = 0;
      yield* stack.destroy();

      const first = yield* stack.deploy(
        PrismaProject("Project", { name: "app", createDatabase: true, region: "us-east-1" }),
      );
      replacementCloud.calls.length = 0;

      const result = yield* stack
        .deploy(
          PrismaProject("Project", {
            name: "app",
            createDatabase: true,
            region: "us-west-1" as const,
          }),
        )
        .pipe(Effect.result);

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("Cannot safely change");
        expect(String(result.failure)).toContain("explicit data migration");
      }
      expect(first.projectId).toBeDefined();
      const operations = replacementCloud.calls.map(([operation]) => operation);
      expect(operations).not.toContain("createProjectDatabase");
      expect(operations).not.toContain("deleteDatabase");
      expect(operations).not.toContain("deleteProject");
      expect(Array.from(replacementCloud.databases.values())).toHaveLength(1);
      expect(Array.from(replacementCloud.databases.values())[0]?.region?.id).toBe("us-east-1");

      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const eventuallyConsistentRegionCloud = makeProjectCloud();
const eventuallyConsistentRegion = Test.make({
  providers: projectLayer(eventuallyConsistentRegionCloud.fake),
});

eventuallyConsistentRegion.test.provider(
  "Project default database creation retries one stale observation",
  (stack) =>
    Effect.gen(function* () {
      eventuallyConsistentRegionCloud.projects.clear();
      eventuallyConsistentRegionCloud.databases.clear();
      yield* stack.destroy();

      const first = yield* stack.deploy(
        PrismaProject("Project", { name: "app", createDatabase: false }),
      );
      eventuallyConsistentRegionCloud.calls.length = 0;
      eventuallyConsistentRegionCloud.staleNextProjectDatabaseObservation();
      const second = yield* stack.deploy(
        PrismaProject("Project", {
          name: "app",
          createDatabase: true,
          region: "us-west-1" as const,
        }),
      );

      expect(second.projectId).toBe(first.projectId);
      expect(second.defaultRegion).toBe("us-west-1");
      expect(Redacted.value(second.directConnectionString!)).toContain(second.databaseId!);
      expect(
        eventuallyConsistentRegionCloud.calls.filter(([operation]) => operation === "getProject")
          .length,
      ).toBeGreaterThanOrEqual(3);
      expect(
        eventuallyConsistentRegionCloud.calls.filter(
          ([operation]) => operation === "listProjectDatabases",
        ).length,
      ).toBeGreaterThanOrEqual(3);

      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const conflictingRegionCloud = makeProjectCloud();
const conflictingRegion = Test.make({ providers: projectLayer(conflictingRegionCloud.fake) });

conflictingRegion.test.provider(
  "Project default database creation rejects a conflict without an observed default",
  (stack) =>
    Effect.gen(function* () {
      conflictingRegionCloud.projects.clear();
      conflictingRegionCloud.databases.clear();
      yield* stack.destroy();

      const first = yield* stack.deploy(
        PrismaProject("Project", { name: "app", createDatabase: false }),
      );
      conflictingRegionCloud.calls.length = 0;
      conflictingRegionCloud.conflictNextProjectDatabaseCreate();

      const result = yield* stack
        .deploy(
          PrismaProject("Project", {
            name: "app",
            createDatabase: true,
            region: "us-west-1" as const,
          }),
        )
        .pipe(Effect.result);

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("does not expose the requested default database");
      }
      expect(first.databaseId).toBeUndefined();
      expect(conflictingRegionCloud.databases.size).toBe(0);
      expect(conflictingRegionCloud.calls.map(([operation]) => operation)).not.toContain(
        "deleteDatabase",
      );

      conflictingRegionCloud.databases.clear();
      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const addDefaultCloud = makeProjectCloud();
const addDefault = Test.make({ providers: projectLayer(addDefaultCloud.fake) });

addDefault.test.provider(
  "Apply adds a missing Project default database without replacing the Project",
  (stack) =>
    Effect.gen(function* () {
      addDefaultCloud.projects.clear();
      addDefaultCloud.databases.clear();
      yield* stack.destroy();

      const first = yield* stack.deploy(
        PrismaProject("Project", { name: "app", createDatabase: false }),
      );
      addDefaultCloud.calls.length = 0;
      const second = yield* stack.deploy(
        PrismaProject("Project", {
          name: "app",
          createDatabase: true,
          region: "us-west-1" as const,
        }),
      );

      expect(second.projectId).toBe(first.projectId);
      expect(second.defaultRegion).toBe("us-west-1");
      expect(addDefaultCloud.databases.size).toBe(1);
      expect(addDefaultCloud.calls.map(([operation]) => operation)).toContain(
        "createProjectDatabase",
      );
      expect(addDefaultCloud.calls.map(([operation]) => operation)).not.toContain("deleteProject");

      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const removeDefaultCloud = makeProjectCloud();
const removeDefault = Test.make({ providers: projectLayer(removeDefaultCloud.fake) });

removeDefault.test.provider(
  "Apply replaces a Project when removing its last default database",
  (stack) =>
    Effect.gen(function* () {
      removeDefaultCloud.projects.clear();
      removeDefaultCloud.databases.clear();
      yield* stack.destroy();

      const first = yield* stack.deploy(
        PrismaProject("Project", { name: "app", createDatabase: true }),
      );
      removeDefaultCloud.calls.length = 0;
      const second = yield* stack.deploy(
        PrismaProject("Project", { name: "app", createDatabase: false }),
      );

      expect(second.projectId).not.toBe(first.projectId);
      expect(second.databaseId).toBeUndefined();
      const operations = removeDefaultCloud.calls.map(([operation]) => operation);
      expect(operations.indexOf("deleteProject")).toBeLessThan(operations.indexOf("createProject"));

      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:database",
      "provider:prisma:project",
      "local",
    ],
  },
);

const apiDatabase = (
  id: string,
  input: {
    projectId: string;
    name?: string;
    region?: string;
    isDefault?: boolean;
    source?: ApiDatabase["source"];
  },
): ApiDatabase => ({
  id,
  type: "database",
  url: `https://api.prisma.test/v1/databases/${id}`,
  name: input.name ?? `database-${id}`,
  status: "ready",
  createdAt,
  isDefault: input.isDefault ?? false,
  defaultConnectionId: `connection-${id}`,
  connections: [apiConnection(id)],
  project: {
    id: input.projectId,
    url: `https://api.prisma.test/v1/projects/${input.projectId}`,
    name: "app",
  },
  region: { id: input.region ?? "us-east-1", name: "Region" },
  source: input.source ?? { type: "empty" },
  branchId: null,
});

const makeDatabaseCloud = () => {
  const databases = new Map<string, ApiDatabase>();
  const calls: Array<[string, unknown?]> = [];
  const project = { defaultRegion: null as string | null };
  let nextId = 1;
  // The same in-memory cloud, served over the wire for the Database resource.
  const fake = makeFakeManagementApi((request) => {
    const segments = request.pathname.split("/").filter((s) => s.length > 0);

    if (segments.length === 3 && segments[1] === "projects" && request.method === "GET") {
      return data(toWireProject(apiProject(segments[2]!, "app", project.defaultRegion)));
    }

    if (request.pathname === "/v1/databases" && request.method === "GET") {
      return page(Array.from(databases.values()).map(toWireDatabase));
    }
    if (request.pathname === "/v1/databases" && request.method === "POST") {
      const input = request.bodyJson as {
        projectId: string;
        name?: string;
        region?: string;
        isDefault?: boolean;
        source?: ApiDatabase["source"];
      };
      calls.push(["createDatabase", input]);
      if (input.isDefault) {
        for (const [id, database] of databases) {
          if (database.project.id === input.projectId && database.isDefault) {
            databases.set(id, { ...database, isDefault: false });
          }
        }
      }
      const id = `database-${nextId++}`;
      const database = apiDatabase(id, input);
      databases.set(id, database);
      return data(toWireCreatedDatabase(database), { status: 201 });
    }

    // No branches: the logical-ID lookup resolves no branch and falls back to the name.
    if (
      segments.length === 4 &&
      segments[1] === "projects" &&
      segments[3] === "branches" &&
      request.method === "GET"
    ) {
      return page([]);
    }

    if (
      segments.length === 4 &&
      segments[1] === "projects" &&
      segments[3] === "databases" &&
      request.method === "GET"
    ) {
      const projectId = segments[2]!;
      return page(
        Array.from(databases.values())
          .filter((database) => database.project.id === projectId)
          .map(toWireDatabase),
      );
    }

    if (segments.length === 3 && segments[1] === "databases") {
      const id = segments[2]!;
      if (request.method === "GET") {
        calls.push(["getDatabase", id]);
        const database = databases.get(id);
        return database === undefined ? notFound("not found") : data(toWireDatabase(database));
      }
      if (request.method === "PATCH") {
        const input = request.bodyJson as { name?: string };
        const database = databases.get(id)!;
        const updated = { ...database, name: input.name ?? database.name };
        databases.set(id, updated);
        return data(toWireDatabase(updated));
      }
      if (request.method === "DELETE") {
        calls.push(["deleteDatabase", id]);
        databases.delete(id);
        return json(null, { status: 204 });
      }
    }

    if (
      segments.length === 4 &&
      segments[1] === "connections" &&
      segments[3] === "rotate" &&
      request.method === "POST"
    ) {
      const id = segments[2]!;
      calls.push(["rotateConnection", id]);
      const database = Array.from(databases.values()).find(
        (candidate) => candidate.defaultConnectionId === id,
      )!;
      return data(apiConnection(database.id, id));
    }

    return unhandled(request);
  });

  return { fake, calls, databases, project };
};

const generatedDatabaseRecoveryCloud = makeDatabaseCloud();
const generatedDatabaseRecovery = Test.make({
  providers: databaseLayer(generatedDatabaseRecoveryCloud.fake),
});

generatedDatabaseRecovery.test.provider(
  "unnamed Database physical names recover exactly without adoption",
  (stack) =>
    Effect.gen(function* () {
      generatedDatabaseRecoveryCloud.databases.clear();
      yield* stack.destroy();
      const instanceId = "00000000000000000000000000000000";
      const name = yield* createPhysicalName({ id: "Database" }).pipe(
        Effect.provideService(ResourceContext, resourceContext(instanceId)),
      );
      generatedDatabaseRecoveryCloud.databases.set("database-generated", {
        ...apiDatabase("database-generated", { projectId: "project-1", name, isDefault: false }),
        connections: [],
      });
      const provider = yield* Provider.findProvider(PrismaDatabase);
      const observed = yield* provider.read!({
        id: "Database",
        instanceId,
        olds: { project: "project-1", isDefault: false },
        output: undefined,
      } as never).pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));

      expect(observed).toBeDefined();
      expect(Unowned.is(observed!)).toBe(false);
      expect((observed as PrismaDatabase["Attributes"]).databaseName).toBe(name);
      const localSecret = Redacted.make("postgres://local-dev-secret");
      const fromDev = yield* provider.read!({
        id: "Database",
        instanceId,
        olds: { project: "project-1", isDefault: false },
        output: {
          databaseId: "dev:database:Database",
          databaseName: "local",
          projectId: "dev:project:Project",
          status: "ready",
          region: null,
          isDefault: false,
          branchId: null,
          defaultConnectionId: null,
          createdAt,
          directConnectionString: localSecret,
          pooledConnectionString: localSecret,
          accelerateConnectionString: localSecret,
          host: "127.0.0.1",
          user: "postgres",
          password: Redacted.make("local-password"),
        },
      } as never).pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));
      expect((fromDev as PrismaDatabase["Attributes"]).databaseId).toBe("database-generated");
      expect((fromDev as PrismaDatabase["Attributes"]).directConnectionString).toBeUndefined();
      expect((fromDev as PrismaDatabase["Attributes"]).password).toBeUndefined();

      generatedDatabaseRecoveryCloud.calls.length = 0;
      const recovered = yield* provider
        .reconcile({
          id: "Database",
          instanceId,
          news: { project: "project-1", isDefault: false },
          olds: { project: "project-1", isDefault: false },
          output: observed,
          bindings: [],
        } as never)
        .pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));
      expect(Redacted.value(recovered.directConnectionString!)).toContain("database-generated");
      expect(generatedDatabaseRecoveryCloud.calls).toContainEqual([
        "rotateConnection",
        "connection-database-generated",
      ]);

      const explicit = {
        ...apiDatabase("database-explicit", {
          projectId: "project-1",
          name: "explicit",
          isDefault: false,
        }),
        connections: [],
      };
      generatedDatabaseRecoveryCloud.databases.set(explicit.id, explicit);
      const adoptionObserved = yield* provider.read!({
        id: "ExplicitDatabase",
        instanceId,
        olds: { project: "project-1", name: "explicit", isDefault: false },
        output: undefined,
      } as never).pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));
      expect(Unowned.is(adoptionObserved!)).toBe(true);
      const wrongRegion = yield* provider
        .reconcile({
          id: "ExplicitDatabase",
          instanceId,
          news: { project: "project-1", name: "explicit", region: "us-west-1", isDefault: false },
          olds: undefined,
          output: adoptionObserved,
          bindings: [],
        } as never)
        .pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)), Effect.result);
      expect(Result.isFailure(wrongRegion)).toBe(true);
      if (Result.isFailure(wrongRegion)) {
        expect(String(wrongRegion.failure)).toContain("can't move to another region");
      }
      const cannotPromoteAdopted = yield* provider
        .reconcile({
          id: "ExplicitDatabase",
          instanceId,
          news: { project: "project-1", name: "explicit", isDefault: true },
          olds: undefined,
          output: adoptionObserved,
          bindings: [],
        } as never)
        .pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)), Effect.result);
      expect(Result.isFailure(cannotPromoteAdopted)).toBe(true);
      if (Result.isFailure(cannotPromoteAdopted)) {
        expect(String(cannotPromoteAdopted.failure)).toContain("cannot manage a default database");
      }
      const adopted = yield* provider
        .reconcile({
          id: "ExplicitDatabase",
          instanceId,
          news: { project: "project-1", name: "explicit", isDefault: false },
          olds: undefined,
          output: adoptionObserved,
          bindings: [],
        } as never)
        .pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));
      expect(adopted.directConnectionString).toBeUndefined();
      expect(
        generatedDatabaseRecoveryCloud.calls.filter(
          ([operation, id]) =>
            operation === "rotateConnection" && id === "connection-database-explicit",
        ),
      ).toEqual([]);

      const adoptedWithRotation = yield* provider
        .reconcile({
          id: "ExplicitDatabase",
          instanceId,
          news: {
            project: "project-1",
            name: "explicit",
            isDefault: false,
            rotateCredentialsOnAdopt: true,
          },
          olds: undefined,
          output: adoptionObserved,
          bindings: [],
        } as never)
        .pipe(Effect.provideService(ResourceContext, resourceContext(instanceId)));
      expect(Redacted.value(adoptedWithRotation.directConnectionString!)).toContain(
        "database-explicit",
      );
      expect(generatedDatabaseRecoveryCloud.calls).toContainEqual([
        "rotateConnection",
        "connection-database-explicit",
      ]);
      generatedDatabaseRecoveryCloud.databases.clear();
      yield* stack.destroy();
    }),
  { tags: ["unit", "provider:prisma", "provider:prisma:database", "local"] },
);

it.effect(
  "refuses an undeletable standalone default database",
  () => {
    let created = false;
    const client = {
      createDatabase: () =>
        Effect.sync(() => {
          created = true;
          throw new Error("must fail before create");
        }),
    } as unknown as PrismaManagementClient;

    return Effect.gen(function* () {
      const provider = yield* PrismaDatabase.Provider;
      const error = yield* provider
        .reconcile({
          id: "Database",
          instanceId: "00000000000000000000000000000000",
          news: { project: "project-1", name: "primary", region: "us-east-1", isDefault: true },
          olds: undefined,
          output: undefined,
          bindings: [],
        } as never)
        .pipe(Effect.flip);

      expect(String(error)).toContain("could never be destroyed");
      expect(created).toBe(false);
    }).pipe(
      Effect.provide(DatabaseProvider()),
      Effect.provide(Layer.succeed(PrismaClient, client)),
      Effect.provide(liveProviderContext),
      Effect.provide(testStackContext),
      Effect.provide(makeFakeManagementApi(unhandled).layer),
      Effect.provide(PlatformServices),
    );
  },
  { tags: ["unit", "provider:prisma", "provider:prisma:database", "local"] },
);

const inheritedRegionCloud = makeDatabaseCloud();
const inheritedRegion = Test.make({ providers: databaseLayer(inheritedRegionCloud.fake) });

inheritedRegion.test.provider(
  "Database region inherit falls back to the default database region",
  (stack) =>
    Effect.gen(function* () {
      inheritedRegionCloud.databases.clear();
      yield* stack.destroy();
      inheritedRegionCloud.databases.set(
        "project-default",
        apiDatabase("project-default", {
          projectId: "project-1",
          name: "project-default",
          region: "us-east-1",
          isDefault: true,
        }),
      );

      const first = yield* stack.deploy(
        PrismaDatabase("Database", { project: "project-1", name: "inherited", region: "inherit" }),
      );
      expect(first.region).toBe("us-east-1");

      inheritedRegionCloud.calls.length = 0;
      const second = yield* stack.deploy(
        PrismaDatabase("Database", { project: "project-1", name: "inherited", region: "inherit" }),
      );
      expect(second.databaseId).toBe(first.databaseId);
      expect(inheritedRegionCloud.calls.map(([operation]) => operation)).not.toContain(
        "createDatabase",
      );

      inheritedRegionCloud.databases.set("project-default", {
        ...inheritedRegionCloud.databases.get("project-default")!,
        region: { id: "us-west-1", name: "US West" },
      });
      inheritedRegionCloud.calls.length = 0;
      const moved = yield* stack.deploy(
        PrismaDatabase("Database", { project: "project-1", name: "inherited", region: "inherit" }),
      );
      expect(moved.databaseId).toBe(first.databaseId);
      expect(moved.region).toBe("us-east-1");
      expect(inheritedRegionCloud.calls.map(([operation]) => operation)).not.toContain(
        "createDatabase",
      );

      yield* stack.destroy();
      inheritedRegionCloud.databases.clear();
    }),
  { tags: ["unit", "provider:prisma", "provider:prisma:database", "local"] },
);

const environmentVariable = {
  id: "env-1",
  type: "environment-variable" as const,
  url: "https://api.prisma.test/v1/environment-variables/env-1",
  projectId: "project-1",
  branchId: null,
  class: "production" as const,
  key: "TOKEN",
  valueKid: "kid-1",
  isManagedBySystem: false,
  createdAt,
  updatedAt: createdAt,
};
const environmentSecrets = new Map([[environmentVariable.id, "foreign"]]);
const environmentCalls: Array<[string, unknown?]> = [];
const environmentClient = {
  listEnvironmentVariables: () => Effect.succeed([environmentVariable]),
  getEnvironmentVariable: (id: string) => Effect.succeed({ ...environmentVariable, id }),
  createEnvironmentVariable: () =>
    Effect.fail(
      new PrismaApiError({
        method: "POST",
        path: "/v1/environment-variables",
        status: 409,
        message: "already exists",
      }),
    ),
  updateEnvironmentVariable: (id: string, input: { value: string }) =>
    Effect.sync(() => {
      environmentCalls.push(["updateEnvironmentVariable", { id, input }]);
      environmentSecrets.set(id, input.value);
      return { ...environmentVariable, id };
    }),
  deleteEnvironmentVariable: (id: string) =>
    Effect.sync(() => {
      environmentSecrets.delete(id);
    }),
} as unknown as PrismaManagementClient;
const environmentAdoption = Test.make({
  providers: environmentVariableLayer(environmentClient),
  adopt: true,
});

environmentAdoption.test.provider(
  "adoption and ordinary deploys always converge write-only environment secrets",
  (stack) =>
    Effect.gen(function* () {
      environmentSecrets.clear();
      environmentSecrets.set(environmentVariable.id, "foreign");
      environmentCalls.length = 0;
      yield* stack.destroy();

      const deploy = () =>
        stack.deploy(
          PrismaEnvironmentVariable("Token", {
            project: "project-1",
            class: "production",
            key: "TOKEN",
            value: Redacted.make("desired"),
          }),
        );

      yield* deploy();
      expect(environmentSecrets.get("env-1")).toBe("desired");

      environmentSecrets.set("env-1", "externally-drifted");
      yield* deploy();
      expect(environmentSecrets.get("env-1")).toBe("desired");
      expect(
        environmentCalls.filter(([operation]) => operation === "updateEnvironmentVariable"),
      ).toHaveLength(2);

      yield* stack.destroy();
    }),
  { tags: ["unit", "provider:prisma", "provider:prisma:environmentvariable", "local"] },
);

const customDomainCalls: Array<[string, unknown?]> = [];
const customDomainCloud = new Map<string, ApiCustomDomain>();
let nextCustomDomainId = 1;
const customDomainClient = {
  listAppDomains: (appId: string) =>
    Effect.sync(() => {
      customDomainCalls.push(["listAppDomains", appId]);
      return Array.from(customDomainCloud.values()).filter((domain) => domain.appId === appId);
    }),
  getCustomDomain: (id: string) =>
    Effect.suspend(() => {
      const domain = customDomainCloud.get(id);
      return domain
        ? Effect.succeed(domain)
        : Effect.fail(
            new PrismaApiError({
              method: "GET",
              path: `/v1/domains/${id}`,
              status: 404,
              message: "not found",
            }),
          );
    }),
  createAppDomain: (appId: string, input: { hostname: string }) =>
    Effect.sync(() => {
      customDomainCalls.push(["createAppDomain", { appId, input }]);
      const id = `domain-${nextCustomDomainId++}`;
      const domain: ApiCustomDomain = {
        id,
        type: "custom-domain" as const,
        url: `https://api.prisma.test/v1/domains/${id}`,
        hostname: input.hostname,
        appId,
        status: "pending_dns" as const,
        foundryStatus: "pending",
        failureReason: null,
        failureCategory: null,
        certExpiresAt: null,
        dnsRecords: [
          { type: "CNAME" as const, name: input.hostname, value: "api.prisma.build", ttl: null },
        ],
        createdAt,
        updatedAt: createdAt,
      };
      customDomainCloud.set(id, domain);
      return { status: 201 as const, domain };
    }),
  retryCustomDomain: (id: string) =>
    Effect.sync(() => {
      customDomainCalls.push(["retryCustomDomain", id]);
      const domain = customDomainCloud.get(id)!;
      const retried: ApiCustomDomain = {
        ...domain,
        status: "verifying",
        foundryStatus: "provisioning",
        failureReason: null,
        failureCategory: null,
        updatedAt: createdAt,
      };
      customDomainCloud.set(id, retried);
      return retried;
    }),
  deleteCustomDomain: (id: string) =>
    Effect.sync(() => {
      customDomainCalls.push(["deleteCustomDomain", id]);
      customDomainCloud.delete(id);
    }),
} as unknown as PrismaManagementClient;
const customDomains = Test.make({ providers: customDomainLayer(customDomainClient) });

customDomains.test.provider(
  "custom domains use the canonical App API and exact status fields",
  (stack) =>
    Effect.gen(function* () {
      customDomainCalls.length = 0;
      customDomainCloud.clear();
      nextCustomDomainId = 1;
      yield* stack.destroy();

      const domain = yield* stack.deploy(
        PrismaCustomDomain("Domain", {
          app: { appId: Output.asOutput("app-1") } as unknown as App,
          hostname: "NEW.EXAMPLE.TEST.",
        }),
      );

      expect(domain.appId).toBe("app-1");
      expect(domain.hostname).toBe("new.example.test");
      expect(domain.foundryStatus).toBe("pending");
      expect(customDomainCalls).toContainEqual(["listAppDomains", "app-1"]);
      expect(customDomainCalls).toContainEqual([
        "createAppDomain",
        { appId: "app-1", input: { hostname: "new.example.test" } },
      ]);

      const replacement = domain;

      customDomainCloud.set(replacement.customDomainId, {
        ...customDomainCloud.get(replacement.customDomainId)!,
        status: "failed",
        foundryStatus: "failed",
        failureReason: "DNS verification failed",
        failureCategory: "dns",
      });
      const provider = yield* Provider.findProvider(PrismaCustomDomain);
      const failed = yield* provider.read!({
        id: "Domain",
        instanceId: "00000000000000000000000000000000",
        olds: { app: "app-1", hostname: "new.example.test" },
        output: replacement,
      } as never);
      const failedDiff = yield* provider.diff!({
        id: "Domain",
        instanceId: "00000000000000000000000000000000",
        olds: { app: "app-1", hostname: "new.example.test" },
        news: { app: "app-1", hostname: "new.example.test" },
        output: failed,
        oldBindings: [],
        newBindings: [],
      } as never);
      expect(failedDiff).toEqual({ action: "update" });
      const activeDiff = yield* provider.diff!({
        id: "Domain",
        instanceId: "00000000000000000000000000000000",
        olds: { app: "app-1", hostname: "new.example.test" },
        news: { app: "app-1", hostname: "new.example.test" },
        output: { ...replacement, status: "active" },
        oldBindings: [],
        newBindings: [],
      } as never);
      expect(activeDiff).toBeUndefined();
      customDomainCalls.length = 0;
      const retried = yield* provider.reconcile({
        id: "Domain",
        instanceId: "00000000000000000000000000000000",
        news: { app: "app-1", hostname: "new.example.test" },
        olds: { app: "app-1", hostname: "new.example.test" },
        output: failed,
        bindings: [],
      } as never);
      expect(retried.customDomainId).toBe(replacement.customDomainId);
      expect(retried.status).toBe("verifying");
      expect(customDomainCalls).toContainEqual(["retryCustomDomain", replacement.customDomainId]);
      expect(
        customDomainCalls.filter(([operation]) => operation === "retryCustomDomain"),
      ).toHaveLength(1);
      const moveDiff = yield* provider.diff!({
        id: "Domain",
        instanceId: "00000000000000000000000000000000",
        olds: { app: "app-1", hostname: "new.example.test" },
        news: { app: "app-2", hostname: "new.example.test" },
        output: retried,
        oldBindings: [],
        newBindings: [],
      } as never).pipe(Effect.result);
      expect(Result.isFailure(moveDiff)).toBe(true);
      if (Result.isFailure(moveDiff)) {
        expect(String(moveDiff.failure)).toContain("cannot atomically replace");
      }
      const hostnameDiff = yield* provider.diff!({
        id: "Domain",
        instanceId: "00000000000000000000000000000000",
        olds: { app: "app-1", hostname: "new.example.test" },
        news: { app: "app-1", hostname: "other.example.test" },
        output: retried,
        oldBindings: [],
        newBindings: [],
      } as never).pipe(Effect.result);
      expect(Result.isFailure(hostnameDiff)).toBe(true);

      const mismatch = yield* provider
        .reconcile({
          id: "Domain",
          instanceId: "00000000000000000000000000000000",
          news: { app: "app-2", hostname: "new.example.test" },
          olds: { app: "app-1", hostname: "new.example.test" },
          output: retried,
          bindings: [],
        } as never)
        .pipe(Effect.result);
      expect(Result.isFailure(mismatch)).toBe(true);

      yield* stack.destroy();
    }),
  {
    tags: [
      "unit",
      "provider:prisma",
      "provider:prisma:app",
      "provider:prisma:customdomain",
      "local",
    ],
  },
);

