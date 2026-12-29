# PDP data model — as it pertains to Prisma Composer

The Prisma Data Platform's actual entity model, read from `pdp-control-plane`
source (schema: `prisma/schema.prisma`; behavior: `services/management-api/**`,
`packages/interactors/**`). This is the ground truth the
[Alchemy lowering](alchemy-lowering.md) maps onto. Scope: only what the
Prisma Composer touches — compute, config, databases; billing/auth/SCM
omitted.

## The entity graph

```mermaid
flowchart TB
  WS[Workspace<br/>auth boundary · service tokens]
  P[Project<br/>encryption keyset - DEK]
  B[Branch<br/>one has the production role]
  VG[VariableGroup — custom<br/>rule on the branch name]
  CVT[ConfigVariable — template<br/>branchId NULL]
  CVO[ConfigVariable — override<br/>branchId set · preview class only]
  A[App<br/>API name: compute service<br/>serviceEndpointDomain]
  DB[Database]
  D[Deployment<br/>DB table: ComputeVersion<br/>foundryVersionId]
  PR[Promotion<br/>kind: build_promote or rollback]
  FV[Foundry version<br/>envVars snapshot · portMapping · status · previewDomain]

  WS --> P
  P --> B
  P --> CVT
  P --> VG
  VG --> CVT
  B --> CVO
  B --> A
  B --> DB
  A --> D
  A --> PR
  PR --> D
  D --> FV
```

Edge semantics, with the properties that matter to us:

- **Workspace → Project.** All API access is workspace-scoped (service token).
- **Project → Branch.** Every project has branches; one carries the production
  role (`PRODUCTION_BRANCH_ROLE`), server-assigned and never asserted by the
  framework. The environment `production` targets the Project's default
  Branch, found by `isDefault`, never by this role, and its resources carry no
  `branchId`; any other environment targets a Branch the CLI resolves before
  Alchemy runs (see
  [alchemy-lowering.md](alchemy-lowering.md#an-app-is-one-project-and-each-environment-is-a-branch-of-it)).
- **Branch → App, Branch → Database.** Both are **branch-scoped** (composite FK
  `[branchId, projectId]`). An App **must be attached to a Branch to deploy** —
  version creation 422s otherwise (`resolveDeployEnvVars.ts`: "Attach the app to
  a Branch before creating a deployment").
- **Project → ConfigVariable (template), Branch → ConfigVariable (override).**
  `ConfigVariable` = `{ projectId, branchId?, groupId?, class: production|preview|custom, key, encryptedValue (AES-GCM under the project DEK), isManagedBySystem }`. `branchId NULL` is a template: a variable in the built-in `production` or `preview` group, or, with `groupId` set and the class `custom`, in a custom group. A set `branchId` is a branch-scoped override, **allowed only for the preview class** (CHECK constraint).
- **Project → VariableGroup (custom).** A custom group has a name and one rule on a branch's git name, `equals` or `startsWith` some text. The built-in `production` and `preview` groups have no row of their own. A branch receives exactly one group: the production branch `production`; any other branch the custom group with an `equals` rule that matches, else the one with the longest matching `startsWith` text, else `preview`. Groups do not combine. `GET /v1/branches/{branchId}` returns the group as `variableGroup: { id, name, class }`, and `GET /v1/branches/{branchId}/variables` lists what the branch receives, with each variable's `key`, `updatedAt`, `isManagedBySystem` and `source` (the group or an override), not paginated. Preflight reads both ([ADR-0064](../90-decisions/ADR-0064-an-app-declares-its-platform-variables-in-its-root-and-the-deploy-copies-no-local-values.md)).
- **App → service variable.** A service can also have variables of its own, stored on its App. They are written by the request that creates a deployment (`variables` in `POST /v1/services/{serviceId}/deployments`, where `null` removes one), or filled by a Connection that belongs to the service (`variables` in `POST /v1/connections`), and stay for later deployments. A deployment request that changes a variable a Connection fills is refused, unless it lists the Connection in `replaceConnectionIds`. A service has at most 50. `GET /v1/services/{serviceId}/variables` lists the names a service receives and where each comes from: its branch's group, an override on the branch, or the service itself. A service variable is used before an override, and an override before the group's value. The variables Composer sets are stored this way ([ADR-0073](../90-decisions/ADR-0073-composer-stores-the-variables-it-sets-on-the-service-they-belong-to.md)), and those with a database's connection string are filled by a Connection ([ADR-0075](../90-decisions/ADR-0075-a-service-gets-its-database-urls-through-a-connection-of-its-own.md)).
- **App → Deployment.** A Deployment is one immutable version of the app (`ComputeVersion` table); `foundryVersionId` links it to the runner's record.
- **App → Promotion → Deployment.** Promotion points the app's stable endpoint
  (`serviceEndpointDomain`) at a deployment; kinds `build_promote` and
  `rollback`; records `coldStartPerformed`.
- **Deployment → Foundry version.** PDP delegates execution to **Foundry**. The
  Foundry version stores `envVars`, `portMapping`, `previewDomain`, `status` —
  PDP's `GET /versions/:id` reads them back from Foundry.

## Identity: `id`, `logicalId`, `displayName`

Project, App (the platform's Service table), Database and Bucket rows each carry three identifiers:

| Identifier | Set by | Identifies | Unique within |
| --- | --- | --- | --- |
| `id` | the platform | one physical row | everywhere |
| `logicalId` | the configuration | the declared entity, on every branch | its Branch (a Project: its workspace) |
| `displayName` | Composer or the platform; Console can change it | nothing; it is a label | nothing |

Each Branch can also store an **application topology**: the declared graph of nodes, ports and edges, every node named by `logicalId` and none by `id` (`PUT /v1/projects/{projectId}/branches/{branchId}/application-topology`). The platform matches topology nodes to rows by string equality on `logicalId`. Composer writes a node's address, its full path from the app name (`shop.catalog`), into both ([ADR-0057](../90-decisions/ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)). The Project's `logicalId` is the app name, which is also the root node's address. The platform's design is the pdp-control-plane [branch topology spec](https://github.com/prisma/pdp-control-plane/blob/main/projects/branch-topology/spec.md).

## The config lifecycle — what is resolved when

This is the timing model Prisma Composer's graph must respect:

| Moment | What happens | Source |
| --- | --- | --- |
| default DB provisioned | nothing since December 2026; before, the Management API **wrote** `DATABASE_URL` and `DATABASE_URL_POOLED` as system-managed project-level production-class ConfigVariable **templates** (user-set values won), and older projects keep them | (removed) |
| any time | ConfigVariable rows are created/updated/deleted via the environment-variables API — **rows only; no effect on any existing version** | `routes/v1/environment-variables.ts` |
| **version create** | saves the service variables sent with the request, then resolves the complete map — the branch's variables (production branch → `production` group; preview branch → its custom group or `preview`, merged with that branch's overrides) with the service's own on top — decrypts it, and hands the **plain map to Foundry with the version**. The env is **frozen into the version** | `interactors/compute/saveServiceVariablesAndDeploy.ts`, `compute-config/` |
| version start | boots the version; **no env re-resolution** | `routes/v1/version-handlers.ts` |
| promote | endpoint routed to the version; `serviceEndpointDomain` persisted. The domain returned at *create* names the domain the service will serve on | `interactors/compute/service.ts` |

Consequences Prisma Composer designs around:

1. **A version's environment is a snapshot taken at version creation.** A value a service's code reads has to be known *before* that service's version-create call. Composer sends its own values in that call. A variable on the branch has to exist by then (the failure mode when it doesn't is documented as PRO-211 in `gotchas.md`).
2. **Changing config requires a new version to take effect.** There is no restart-on-config-change and no live re-resolution; a late-written variable never reaches an existing version. Propagating a changed value (e.g. a producer's new URL) into a consumer therefore means creating a new consumer version — which Composer does: a deploy whose variables changed replaces the deployment, so the change reaches the running service (see the change-propagation note in [alchemy-lowering.md](alchemy-lowering.md#a-service-is-redeployed-only-when-its-code-or-configuration-changes)).
3. **`DATABASE_URL` is not a separate mechanism.** Where it exists it flows through the same materialization as user variables. The platform wrote it, system-managed, for a project's default database until December 2026; older projects keep it, and new ones do not get it. Prisma Composer refuses to bind the name, never changes the platform's variable, and creates no default database (see [alchemy-lowering.md](alchemy-lowering.md#an-app-written-in-code-never-uses-database_url)); every database URL a service written in code consumes is an explicit, service-named variable.
4. **A branch and the group it receives are the platform's environments model** — the substrate [an environment as a Branch](../10-domains/deploy-cli.md#environments-and-containers) is built on: an environment other than `production` is a Branch, and it receives the variables the user has set in the custom group that matches its name, or in `preview`. Composer writes none of its own there. The platform is removing per-branch overrides; existing ones still apply.

## Related

- [`alchemy-lowering.md`](alchemy-lowering.md) — the Alchemy resources we define
  over this model, and the lowering graphs.
- [`../03-domain-model/layering.md`](../03-domain-model/layering.md) — where the
  hosting plane sits in Prisma Composer's three-plane picture.
