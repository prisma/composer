/**
 * What a plan would delete of the resources that hold data. Alchemy keeps a row's replaced
 * generations under it, in `old`, and deletes them after the apply, so a plan can delete data
 * without listing a deletion.
 */
import type { DataResourceDescriptor } from '@internal/core/config';
import { blindCast } from '@internal/foundation/casts';
import { Unowned } from 'alchemy/AdoptPolicy';
import type * as Alchemist from 'alchemy/Alchemist';
import { Artifacts, createArtifactStore, makeScopedArtifacts } from 'alchemy/Artifacts';
import { isResolved } from 'alchemy/Diff';
import { generateInstanceId } from 'alchemy/InstanceId';
import {
  type ProviderError,
  type ProviderService,
  tryFindProviderByType,
  tryFindProviderRegistrationByType,
} from 'alchemy/Provider';
import { stampedMode } from 'alchemy/ProviderMode';
import { ResourceContext } from 'alchemy/ResourceContext';
import { type ResourceState, State } from 'alchemy/State';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';

/** Why a deploy would delete a resource. */
export type DataLossCause =
  /** The code has nothing at its address. */
  | { readonly kind: 'removed' }
  /** The code still has the node, and the resource would be replaced. `changes` holds the plain settings that differ. */
  | { readonly kind: 'replaced'; readonly changes: readonly ChangedSetting[] }
  /** An earlier deploy that didn't finish left it behind, and it isn't the one its address stands for now. */
  | { readonly kind: 'left-over' };

export interface ChangedSetting {
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

/** One resource with data that a deploy would delete. Plain data. */
export interface DataLoss {
  readonly address: string;
  readonly kind: string;
  readonly platformId: string;
  readonly cause: DataLossCause;
  readonly deleteCommand?: string;
}

/** A resource the plan would delete although the app goes on using it. */
export interface DataAtRisk extends DataLoss {
  /** The deploy state's row that names it for deletion. */
  readonly row: string;
}

/** Whether a converge may delete data. */
export type DataLossPolicy =
  | 'permitted'
  | {
      /** The deployed app's name. */
      readonly app: string;
      /** The types that hold data, by Alchemy resource type. */
      readonly resources: Readonly<Record<string, DataResourceDescriptor>>;
      /** Called once between plan and apply, also with an empty list. Resolves to go on; throws to stop before anything is applied. */
      readonly approve: (losses: readonly DataLoss[]) => Promise<void>;
    };

/** `approve` threw. */
export class DataLossDeclined extends Data.TaggedError('DataLossDeclined')<{
  readonly error: unknown;
}> {}

/** The plan would delete data that no deploy may delete. */
export class DataLossRefused extends Data.TaggedError('DataLossRefused')<{
  readonly resources: readonly DataAtRisk[];
}> {}

type StackPlan = Alchemist.StackPlan<unknown>;
type NativePlan = StackPlan['native'];
type PlannedNode = NativePlan['resources'][string];

interface Doomed {
  readonly fqn: string;
  readonly logicalId: string;
  readonly row: ResourceState;
  readonly cause: DataLossCause;
}

interface Staying {
  readonly fqn: string;
  readonly logicalId: string;
  readonly resourceType: string;
  readonly row: ResourceState | undefined;
  /** What the apply reconciles it with; undefined when the apply leaves it alone. */
  readonly props: unknown;
  /** Its predecessors are deleted before it is created, so finding one at its address is no conflict. */
  readonly deleteFirst: boolean;
}

function generationsOf(row: ResourceState): readonly ResourceState[] {
  return row.status === 'replacing' || row.status === 'replaced'
    ? [row, ...generationsOf(row.old)]
    : [row];
}

function plainText(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? { ...value } : {};
}

function changedSettings(before: unknown, after: unknown): readonly ChangedSetting[] {
  const olds = record(before);
  return Object.entries(record(after)).flatMap(([name, value]) => {
    const from = plainText(olds[name]);
    const to = plainText(value);
    return from === undefined || to === undefined || from === to ? [] : [{ name, from, to }];
  });
}

const LEFT_OVER = { kind: 'left-over' } as const;

function deletedGenerations(node: PlannedNode): {
  readonly current: ResourceState | undefined;
  readonly doomed: readonly Omit<Doomed, 'fqn' | 'logicalId'>[];
} {
  const { state } = node;
  if (state === undefined) return { current: undefined, doomed: [] };
  const [current, ...older] = generationsOf(state);
  const leftOver = older.map((row) => ({ row, cause: LEFT_OVER }));
  const resumes =
    (state.status === 'replacing' || state.status === 'replaced') &&
    !(node.action === 'replace' && node.restart === true);
  if (node.action !== 'replace' || resumes) return { current, doomed: leftOver };
  return {
    current: undefined,
    doomed: [
      {
        row: state,
        cause: { kind: 'replaced', changes: changedSettings(state.props, node.props) },
      },
      ...leftOver,
    ],
  };
}

function sortGenerations(plan: NativePlan): {
  readonly doomed: readonly Doomed[];
  readonly staying: readonly Staying[];
} {
  const doomed: Doomed[] = [];
  const staying: Staying[] = [];
  const retain = (fqn: string, logicalId: string, row: ResourceState): void => {
    staying.push({
      fqn,
      logicalId,
      resourceType: row.resourceType,
      row,
      props: undefined,
      deleteFirst: false,
    });
  };

  for (const node of Object.values(plan.deletions)) {
    if (node === undefined) continue;
    const { FQN: fqn, LogicalId: logicalId } = node.resource;
    const [current, ...older] = generationsOf(node.state);
    if (node.action === 'orphaned') {
      for (const row of [current, ...older]) if (row !== undefined) retain(fqn, logicalId, row);
      continue;
    }
    if (current !== undefined) {
      doomed.push({ fqn, logicalId, row: current, cause: { kind: 'removed' } });
    }
    doomed.push(...older.map((row) => ({ fqn, logicalId, row, cause: LEFT_OVER })));
  }

  for (const node of Object.values(plan.resources)) {
    const { FQN: fqn, LogicalId: logicalId, Type: resourceType } = node.resource;
    const generations = deletedGenerations(node);
    staying.push({
      fqn,
      logicalId,
      resourceType,
      row: generations.current,
      props: node.action === 'noop' ? node.state.props : node.props,
      deleteFirst: node.action === 'replace' && node.deleteFirst,
    });
    for (const { row, cause } of generations.doomed) {
      if (node.resource.RemovalPolicy === 'retain') retain(fqn, logicalId, row);
      else doomed.push({ fqn, logicalId, row, cause });
    }
  }
  return { doomed, staying };
}

interface ReadTarget {
  readonly fqn: string;
  readonly logicalId: string;
  readonly resourceType: string;
  readonly instanceId: string;
  readonly props: unknown;
  readonly attributes: unknown;
}

const readFromPlatform = (
  provider: ProviderService,
  { fqn, logicalId, resourceType, instanceId, props, attributes }: ReadTarget,
): Effect.Effect<unknown, ProviderError> =>
  provider.read === undefined
    ? Effect.succeed(undefined)
    : provider
        .read({
          id: logicalId,
          fqn,
          instanceId,
          olds: blindCast<never, 'the props Alchemy stored or planned for this resource type'>(
            props,
          ),
          output: blindCast<never, 'the attributes Alchemy stored for this resource type'>(
            attributes,
          ),
        })
        .pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ResourceContext, { logicalId, fqn, instanceId, type: resourceType }),
              Layer.succeed(Artifacts, makeScopedArtifacts(createArtifactStore(), fqn)),
            ),
          ),
        );

const providerOf = Effect.fn(function* (resourceType: string, row: ResourceState | undefined) {
  const provider = yield* tryFindProviderByType(
    resourceType,
    row === undefined ? undefined : stampedMode(row),
  );
  if (Option.isNone(provider)) {
    return yield* Effect.die(new Error(`No provider is registered for "${resourceType}".`));
  }
  return provider.value;
});

/**
 * What the apply would delete for a doomed row, or undefined when it would delete nothing. Finds
 * a row without attributes exactly as Alchemy's delete does, so an interrupted create can't block
 * every later deploy.
 */
const attributesToDelete = Effect.fn(function* ({ fqn, logicalId, row }: Doomed) {
  const provider = yield* providerOf(row.resourceType, row);
  const { resourceType, instanceId, props, attr } = row;
  const target = { fqn, logicalId, resourceType, instanceId, props };
  if (attr !== undefined) {
    if (provider.read === undefined) return record(attr);
    const observed = yield* readFromPlatform(provider, { ...target, attributes: attr });
    return observed === undefined ? undefined : record(observed);
  }
  if (row.adoptionBlocked === 'migrated-fqn' || row.propsIncomplete === true) return undefined;
  const recovered = yield* readFromPlatform(provider, { ...target, attributes: undefined }).pipe(
    Effect.catchDefect(() => Effect.succeed(undefined)),
  );
  return recovered === undefined || Unowned.is(recovered) ? undefined : record(recovered);
});

/** The resource a staying node holds after the apply, or undefined when the apply creates one. A provider finds an existing one by the node's address when the row names none, or names one that is gone. */
const attributesInUse = Effect.fn(function* (node: Staying) {
  const { fqn, logicalId, resourceType, row, props } = node;
  const provider = yield* providerOf(resourceType, row);
  const target = { fqn, logicalId, resourceType, props };
  const recorded = row?.resourceType === resourceType ? row.attr : undefined;
  const instanceId = row?.instanceId ?? (yield* generateInstanceId());
  if (recorded !== undefined) {
    if (provider.read === undefined || props === undefined) return record(recorded);
    const observed = yield* readFromPlatform(provider, {
      ...target,
      instanceId,
      attributes: recorded,
    });
    if (observed !== undefined) return record(observed);
  }
  if (props === undefined || !isResolved(props)) return undefined;
  const found = yield* readFromPlatform(provider, { ...target, instanceId, attributes: undefined });
  return found === undefined ? undefined : record(found);
});

interface DataType {
  /** The name the extension lists it under, also for a row with an older one. */
  readonly type: string;
  readonly descriptor: DataResourceDescriptor;
}

/** Each data type, also under the older names its provider answers to. */
const dataTypesByName = (resources: Readonly<Record<string, DataResourceDescriptor>>) =>
  Effect.gen(function* () {
    const byName = new Map<string, DataType>();
    for (const [type, descriptor] of Object.entries(resources)) {
      byName.set(type, { type, descriptor });
      const provider = yield* tryFindProviderRegistrationByType(type);
      if (Option.isNone(provider)) continue;
      for (const alias of provider.value.aliases ?? []) byName.set(alias, { type, descriptor });
    }
    return byName;
  });

/** Two rows, or two generations of one, can name the same resource. */
function oncePerResource(
  found: readonly { readonly type: string; readonly loss: DataLoss }[],
): readonly DataLoss[] {
  const byResource = new Map<string, DataLoss>();
  for (const { type, loss } of found) {
    const key = JSON.stringify([type, loss.platformId]);
    const known = byResource.get(key);
    if (known === undefined || known.cause.kind === 'left-over') byResource.set(key, loss);
  }
  return [...byResource.values()];
}

/**
 * Stops the converge between plan and apply unless `approve` accepts what the plan would delete.
 * A plan that would delete a resource the app goes on using is refused before anyone is asked.
 */
export const approveDataLoss = (plan: StackPlan, policy: DataLossPolicy) =>
  Effect.gen(function* () {
    if (policy === 'permitted') return;
    const { app } = policy;
    const dataTypes = yield* dataTypesByName(policy.resources);
    const { doomed, staying } = sortGenerations(plan.native);

    const found = yield* Effect.forEach(
      doomed,
      (generation) =>
        Effect.gen(function* () {
          const dataType = dataTypes.get(generation.row.resourceType);
          if (dataType === undefined) return [];
          const { type, descriptor } = dataType;
          const attributes = yield* attributesToDelete(generation);
          if (attributes === undefined) return [];
          const resource = { app, id: generation.logicalId, attributes };
          const deleteCommand = descriptor.deleteCommand?.(resource);
          const loss: DataLoss = {
            ...descriptor.identify(resource),
            kind: descriptor.kind,
            cause: generation.cause,
            ...(deleteCommand === undefined ? {} : { deleteCommand }),
          };
          return [{ row: generation.fqn, type, loss }];
        }),
      { concurrency: 8 },
    ).pipe(Effect.map((lists) => lists.flat()));

    const inUse = yield* Effect.forEach(
      found.length === 0 ? [] : staying,
      (node) =>
        Effect.gen(function* () {
          const descriptor = dataTypes.get(node.resourceType)?.descriptor;
          if (descriptor === undefined) return [];
          const attributes = yield* attributesInUse(node);
          if (attributes === undefined) return [];
          const replaces = node.deleteFirst && node.row?.attr === undefined ? node.fqn : undefined;
          return [
            {
              kind: descriptor.kind,
              ...descriptor.identify({ app, id: node.logicalId, attributes }),
              replaces,
            },
          ];
        }),
      { concurrency: 8 },
    ).pipe(Effect.map((lists) => lists.flat()));

    const atRisk = found.flatMap(({ row, loss }): DataAtRisk[] =>
      inUse.some(
        ({ kind, platformId, replaces }) =>
          kind === loss.kind && platformId === loss.platformId && replaces !== row,
      )
        ? [{ ...loss, row }]
        : [],
    );
    if (atRisk.length > 0) return yield* new DataLossRefused({ resources: atRisk });

    const occupied = new Set(
      [
        ...inUse,
        ...staying.flatMap(({ resourceType, logicalId }) => {
          const kind = dataTypes.get(resourceType)?.descriptor.kind;
          return kind === undefined ? [] : [{ kind, address: logicalId }];
        }),
      ].map(({ kind, address }) => JSON.stringify([kind, address])),
    );
    const losses = oncePerResource(
      found.map(({ type, loss }) => ({
        type,
        loss:
          loss.cause.kind === 'removed' && occupied.has(JSON.stringify([loss.kind, loss.address]))
            ? { ...loss, cause: LEFT_OVER }
            : loss,
      })),
    );

    yield* Effect.tryPromise({
      try: () => policy.approve(losses),
      catch: (error) => new DataLossDeclined({ error }),
    });
    if (found.length > 0) yield* requireDeployState(plan);
  }).pipe(Effect.provide(plan.context));

/** Reads the state once more. A person can take longer than the state's lease lives, for example on a closed laptop, and the plan is then outdated: a store with a lease refuses here, before the apply changes anything. */
const requireDeployState = ({ stack: { name: stack, stage } }: StackPlan) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    yield* state.list({ stack, stage });
  });
