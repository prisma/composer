/** The `compute` node kind's descriptor: the four service hooks — provision, serialize, package, deploy — plus `reserve`, which stands in for the last two when the service runs a dev server (ADR-0056). */

import type { ServiceLowering } from '@internal/core/deploy';
import { describeDocument, type PlatformMarkerUse } from '@internal/input-document';
import {
  ARTIFACT_CONTENT_TYPE,
  appAfter,
  ENTITY_KINDS,
  packageComputeArtifact,
} from '@internal/lowering';
import * as Prisma from '@internal/prisma-provider';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { configKey } from '../config-key.ts';
import { preflightView } from '../control/preflight-payload.ts';
import { GeneratedParam } from '../generated-param-resource.ts';
import {
  fromLegacyId,
  legacyGeneratedParamId,
  legacyNodeResourceId,
} from '../legacy-resource-ids.ts';
import { provisionedEdges } from '../provisioned-edges.ts';
import { resourceId } from '../resource-ids.ts';
import { encode, type InputDocumentRow, paramEntries, serializeInput } from '../serializer.ts';
import { declareServiceVariableNames } from '../service-variable-names.ts';
import { COMPOSER_NAME_PREFIX } from '../variable-name.ts';
import {
  asOwnRow,
  cloudApplicationOf,
  type DatabaseVariable,
  endpointDomainOf,
  isServiceProvisioned,
  localVariable,
  logicalIdProp,
  projectIdOf,
  type ResolvedCloudOptions,
  type VariableValue,
  validatePlatformName,
  variableValue,
} from './shared.ts';
import { templateVariableValues, writeLocalTemplateVariables } from './template-variable-values.ts';

/** `compute({ listens: false })`, read structurally: the node may be a copy made by another bundle of this package, so `instanceof` cannot be relied on. */
function declaresNoListening(node: unknown): boolean {
  return typeof node === 'object' && node !== null && 'listens' in node && node.listens === false;
}

/**
 * compute's provision → serialize/deploy handoff. `serviceId` is an
 * `Output<string>`, not a `string`: the whole stack effect runs before Alchemy
 * applies anything, so a yielded resource's attributes are lazy references
 * that only resolve at apply time. It reaches `Deployment`'s `app` prop
 * unchanged — that prop takes `Input<string | App>`, which accepts the
 * reference. `projectId` really is a `string`: it comes from the CLI's
 * environment, not from a resource attribute.
 */
export interface ComputeProvisioned {
  readonly serviceId: Output.Output<string>;
  readonly projectId: string;
  /** The platform-assigned public origin domain. Read it through `endpointDomainOf`, which fails the deploy when the platform reported none. */
  readonly endpointDomain: Output.Output<string | undefined>;
}

/** compute's serialize → deploy handoff. */
export interface ComputeSerialized {
  /** The `COMPOSER_` variables the service reads at boot. One with no value is left out. */
  readonly variables: Readonly<Record<string, VariableValue>>;
  /** The `COMPOSER_` variables that hold a database's connection string, which are not in `variables`. Empty under `prisma dev`. */
  readonly databaseVariables: readonly DatabaseVariable[];
  /** Platform variables the service reads and Composer does not write; each joins the triggers as `<name>:updatedAt`. */
  readonly platformVariables: readonly string[];
  /** The port the service listens on, which its deployment routes to. */
  readonly port: number;
  readonly input?: InputDocumentRow;
}

/** How many variables Prisma Cloud stores on one service. */
const MAX_SERVICE_VARIABLES = 50;

const tooManyVariablesError = (address: string, count: number) =>
  new Error(
    `The service "${address}" needs ${count} variables, but Prisma Cloud stores at most ${MAX_SERVICE_VARIABLES} on one service. If you are adding entries or dependencies, leave some of them out. Do not make room with a database or bucket that is already deployed: removing it from this app, or moving it to another app, deletes it and its data.`,
  );

/** The value of a `serviceOrigin(target)` leaf: the target service's endpoint domain. */
function originOf(
  services: ReadonlyMap<string, unknown> | undefined,
  target: string,
  consumer: string,
): Output.Output<string> {
  const provisioned = services?.get(target);
  if (provisioned === undefined || !isServiceProvisioned(provisioned)) {
    const known =
      [...(services ?? [])]
        .filter(([, value]) => isServiceProvisioned(value))
        .map(([id]) => id)
        .join(', ') || '(none)';
    throw new Error(
      `service "${consumer}" binds serviceOrigin("${target}"), but no compute service has that ` +
        `address — known services: ${known}.`,
    );
  }
  return endpointDomainOf(
    provisioned,
    target,
    `cannot resolve serviceOrigin("${target}") for "${consumer}"`,
  );
}

const sortedMarkerNames = (markers: readonly PlatformMarkerUse[]): string[] =>
  [...new Set(markers.map((marker) => marker.name))].sort();

function inputDetails(serialized: ComputeSerialized): {
  readonly details?: Readonly<Record<string, string>>;
} {
  if (serialized.input === undefined) return {};
  return {
    details: {
      input: describeDocument(JSON.parse(serialized.input.value)),
      ...(serialized.input.absent.length > 0 ? { absent: serialized.input.absent.join('\n') } : {}),
    },
  };
}

/**
 * Returns the PRECISE descriptor type, not the erased `NodeDescriptor`: the
 * registry in control.ts erases it on assignment anyway (method bivariance),
 * but s3-store composes over these hooks and needs their P/S to stay visible.
 * Annotating this `NodeDescriptor` would force s3-store to cast them back.
 */
export function computeDescriptor(
  o: () => ResolvedCloudOptions,
): { readonly kind: 'service' } & ServiceLowering<ComputeProvisioned, ComputeSerialized> {
  return {
    kind: 'service' as const,
    // The service as a PLACE inside the application's Project: the App,
    // identity-bearing only, no code runs.
    provision: ({ address, application, graph }) =>
      Effect.gen(function* () {
        const app = graph.root.id;
        validatePlatformName('App', address);
        const projectId = projectIdOf(application);
        const { branchId } = cloudApplicationOf(application);
        const svc = yield* Prisma.App(resourceId(address), {
          project: projectId,
          displayName: address,
          ...(o().region !== undefined ? { regionId: o().region } : {}),
          ...(branchId !== undefined ? { branchId } : {}),
          ...logicalIdProp(application, address),
        }).pipe(asOwnRow, fromLegacyId(legacyNodeResourceId(app, address, 'svc')));
        return { serviceId: svc.appId, projectId, endpointDomain: svc.appEndpointDomain };
      }),

    serialize: (ctx, provisioned, config) =>
      Effect.gen(function* () {
        const { id, address, node, graph } = ctx;
        const app = graph.root.id;
        if (node.kind !== 'service') {
          throw new Error(`prisma-cloud: cannot serialize non-service node "${address}".`);
        }
        const svc = node;
        const variables: Record<string, VariableValue> = {};
        const databaseVariables: DatabaseVariable[] = [];
        const { branchless } = cloudApplicationOf(ctx.application);

        for (const d of paramEntries(svc)) {
          const value =
            d.owner === 'service' ? config.service[d.name] : config.inputs[d.owner.input]?.[d.name];
          // Boot's coerce() reads a missing variable as absent → undefined.
          // Mirrors stash(), keeping writer and reader consistent.
          if (value === undefined) continue;
          const key = configKey(address, d);
          const { owner } = d;
          const producer =
            owner !== 'service' && d.name === 'url' && !branchless
              ? graph.edges.find(
                  (e) => e.kind === 'dependency' && e.to === id && e.input === owner.input,
                )?.from
              : undefined;
          // Only the database nodes hand over a `databaseId`.
          const databaseId =
            producer === undefined ? undefined : ctx.lowered.get(producer)?.['databaseId'];
          if (producer !== undefined && Output.isOutput(databaseId)) {
            databaseVariables.push({ key, address: producer, databaseId, endpoint: 'direct' });
          } else {
            variables[key] = variableValue(encode(owner, value));
          }
        }

        const inputRow = serializeInput(
          svc,
          address,
          graph.inputBindings.find((b) => b.serviceAddress === address)?.binding,
          { absentVariables: preflightView(ctx.preflight).absentVariables },
        );
        if (inputRow !== undefined) {
          // Each generated leaf: generate its value ONCE (the resource keeps it
          // stable across redeploys via its persisted output) and provision it
          // under the framework var the document's `$generated` pointer names.
          // The resource id is stable per service+leaf so reconcile finds the
          // existing value instead of regenerating.
          for (const leaf of inputRow.generated) {
            // References the target's App, not its Deployment, so its consumers form no cycle.
            const value =
              leaf.origin !== undefined
                ? originOf(ctx.services, leaf.origin, address)
                : (yield* GeneratedParam(resourceId(address, 'generated', leaf.path), {
                    bytes: leaf.bytes,
                  }).pipe(fromLegacyId(legacyGeneratedParamId(app, address, leaf.path)))).value;
            variables[leaf.varName] = variableValue(value);
          }
        }

        // ADR-0031: this node's own faceted inputs already got their edge's
        // key above, through the generic param loop — core's buildConfig
        // fills a provisioned param like any other, so there is no
        // consumer-side special case left to write here.

        // Provider side (ADR-0031). Compute never names a brand — it looks
        // one up. Two kinds of registered entries:
        //
        //  · Edge-derived (`value(refs)`) — driven by the PROVIDER, not by
        //    its edges: asked even with no inbound edge for that brand,
        //    because "no edges" and "no var" are not the same thing — an
        //    absent var reads as "never provisioned" (local dev, tests), so
        //    a deployed provider with zero wired consumers must still be
        //    able to emit a deny-everything value. Whether an empty set
        //    means deny-all or emit-nothing is that param's own call, so it
        //    may return undefined to write no row at all. The expose check
        //    is main's and stays for these: a service that exposes nothing
        //    can never be any binding's provider.
        //
        //  · Service-derived (`valueForService(provisioned, address)`) —
        //    derived from this service's OWN provisioned attributes (e.g.
        //    its origin), so EVERY compute service is asked, exposing or
        //    not; the expose check does not apply.
        const exposes = svc.expose !== undefined && Object.keys(svc.expose).length > 0;
        const refsByBrand = new Map<symbol, unknown[]>();
        if (exposes) {
          for (const edge of provisionedEdges(graph)) {
            if (edge.providerAddress !== address) continue;
            const ref = ctx.provisioned.get(edge.edgeId);
            if (ref === undefined) continue;
            const refs = refsByBrand.get(edge.brand) ?? [];
            refs.push(ref);
            refsByBrand.set(edge.brand, refs);
          }
        }
        for (const [brand, entry] of o().providerParams) {
          const raw =
            'valueForService' in entry
              ? entry.valueForService(provisioned, address)
              : exposes
                ? entry.value(refsByBrand.get(brand) ?? [])
                : undefined;
          if (raw === undefined) continue;
          // The value may still be an unresolved deploy-time Output (a
          // minted key or the provisioned endpoint domain isn't known until
          // Alchemy applies it) or already a plain value (e.g. a zero-refs
          // deny-all literal) — either way it is JSON-encoded through the
          // same `encode` a declared param's own literal takes, never a
          // brand-invented format.
          variables[configKey(address, { owner: 'service', name: entry.name })] = variableValue(
            Output.isOutput(raw)
              ? Output.map(raw, (v) => encode('service', v))
              : encode('service', raw),
          );
        }

        // Carries the resolved port to deploy(); falls back to 3000 if unset.
        // This is the only place the raw, untyped config is read, so it is the
        // only place the fallback belongs — from here on `port` is a number.
        const port = typeof config.service['port'] === 'number' ? config.service['port'] : 3000;
        return {
          variables,
          databaseVariables,
          platformVariables: inputRow !== undefined ? sortedMarkerNames(inputRow.markers) : [],
          port,
          ...(inputRow !== undefined ? { input: inputRow } : {}),
        };
      }),

    // Deterministic tar.gz (fixed mtimes/ordering) so unchanged inputs hash
    // identically; the fs/tar work itself lives in @internal/lowering.
    package: ({ id, node }, { assembled, address }, serialized) =>
      Effect.try(() =>
        packageComputeArtifact({
          id,
          bundleDir: assembled.dir,
          appEntry: assembled.entry,
          address,
          ...(declaresNoListening(node) ? { listens: false } : {}),
          ...(serialized.input !== undefined
            ? { inputDocument: JSON.parse(serialized.input.value) }
            : {}),
        }),
      ),

    deploy: (ctx, provisioned, artifact, serialized) =>
      Effect.gen(function* () {
        const { id, address, application, graph, lowered, preflight } = ctx;
        // Only to order this deployment after its producers are live; their values reach it through its variables.
        const producerOutputs = graph.edges
          .filter((edge) => edge.kind === 'dependency' && edge.to === id)
          .flatMap((edge) => Object.values(lowered.get(edge.from) ?? {}))
          .filter(Output.isOutput);
        const { platformVariableVersion } = preflightView(preflight);
        const template = yield* templateVariableValues(ctx, o().region);
        const variables = { ...serialized.variables, ...template.variables };
        const databaseVariables = [...serialized.databaseVariables, ...template.databaseVariables];
        const count = Object.keys(variables).length + databaseVariables.length;
        const { branchless } = cloudApplicationOf(application);
        if (count > MAX_SERVICE_VARIABLES && !branchless) {
          throw tooManyVariablesError(address, count);
        }
        // `prisma dev` stores no variables on a service, so it has none to remove.
        const removable = branchless
          ? {}
          : {
              removableVariables: {
                prefix: COMPOSER_NAME_PREFIX,
                names: (yield* declareServiceVariableNames(address, Object.keys(variables))).names,
              },
              serviceConnections: {
                name: address,
                variables: databaseVariables.map(({ key }) => key),
              },
            };
        const connectionIds: Record<string, Output.Output<string>> = {};
        const databaseIds = new Map(databaseVariables.map((v) => [v.address, v.databaseId]));
        for (const [database, databaseId] of databaseIds) {
          const connection = yield* Prisma.ServiceConnection(
            resourceId(address, 'connection', database),
            {
              service: provisioned.serviceId,
              database: databaseId,
              name: address,
              variables: databaseVariables
                .filter((variable) => variable.address === database)
                .map(({ key, endpoint }) => ({ key, endpoint })),
            },
          );
          connectionIds[`${database}:connection`] = connection.connectionId;
        }
        const app = graph.root.id;
        const deployment = yield* Prisma.Deployment(resourceId(address, 'deployment'), {
          // `app` carries the ordering edges as well as the app id — see
          // `appAfter` for why it is the only prop that can.
          app: appAfter(provisioned.serviceId, [...producerOutputs, ...template.databasesReady]),
          artifactPath: artifact.path,
          // The artifact IS a gzipped tar (see @internal/lowering's packager);
          // the provider sends this as the upload's Content-Type and folds it into
          // the fingerprint that decides whether a new deployment is needed.
          artifactContentType: ARTIFACT_CONTENT_TYPE,
          // The key name is historical: under `prisma dev` the member holds an
          // HMAC of the value, and renaming it would redeploy every hosted
          // deployment once.
          triggers: {
            ...Object.fromEntries(
              serialized.platformVariables.map((name) => [
                `${name}:updatedAt`,
                platformVariableVersion(name) ?? '?',
              ]),
            ),
            // A deployment keeps the values it was created with, so a new Connection needs a new one.
            ...connectionIds,
          },
          variables,
          ...removable,
          // Route to the port the app actually binds (the service's `port`
          // param, resolved by serialize) — not a hardcoded constant.
          portMapping: { http: serialized.port },
          // A Composer deploy always ships: upload the artifact, wait for it
          // to run, then move the app's stable endpoint onto it. Neither is
          // configurable — "deployed but not serving" is not a state Composer
          // expresses.
          start: true,
          promote: true,
        }).pipe(fromLegacyId(legacyNodeResourceId(app, address, 'deploy')));
        const url = endpointDomainOf(provisioned, address);
        return {
          outputs: {
            // The App's domain, not the deployment's: the deployment's is unknown while planning, so every consumer of this url would get a new deployment.
            url,
            projectId: provisioned.projectId,
            // From the deployment, so it resolves once this service is live: a custom domain binds to the live version, and its consumers' deployments wait for it.
            serviceId: deployment.appId,
          },
          entities: [
            {
              kind: ENTITY_KINDS.computeService,
              id: provisioned.serviceId,
              url,
              ...inputDetails(serialized),
            },
          ],
        };
      }),

    // ADR-0056: a service that runs its build adapter's dev server under
    // `prisma dev` has no artifact and no deployment. It reads its input
    // document and its variables from `env.json`.
    reserve: (ctx, provisioned, serialized) =>
      Effect.gen(function* () {
        const { address, application } = ctx;
        const { input } = serialized;
        const variables = {
          ...serialized.variables,
          ...(input !== undefined ? { [input.key]: variableValue(input.value) } : {}),
        };
        for (const [key, value] of Object.entries(variables)) {
          yield* localVariable(application, resourceId(address, 'env', key), key, value);
        }
        yield* writeLocalTemplateVariables(ctx, o().region);
        const url = endpointDomainOf(provisioned, address);
        return {
          outputs: { url, projectId: provisioned.projectId, serviceId: provisioned.serviceId },
          entities: [
            {
              kind: ENTITY_KINDS.computeService,
              id: provisioned.serviceId,
              url,
              ...inputDetails(serialized),
            },
          ],
        };
      }),
  } satisfies { readonly kind: 'service' } & ServiceLowering<ComputeProvisioned, ComputeSerialized>;
}
