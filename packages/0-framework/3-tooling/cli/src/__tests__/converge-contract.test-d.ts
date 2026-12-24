// Contract 3's shapes, opaque ones by reference: on a failure update the copy, and bump CONVERGE_CONTRACT if the other side cannot read the new shape.
import { expectTypeOf, test } from 'bun:test';
import type {
  CallerCredentials,
  ContainerInstance,
  LocalTargetDescriptor,
} from '@internal/core/config';
import type {
  AlchemyStateLayer,
  DeployedNode,
  DeploymentResult,
  LowerOptions,
} from '@internal/core/deploy';
import type { devState, localTargetProviders } from '@internal/core/local-target';
import type { NextAction as EngineNextAction } from '@prisma/cli-engine/protocol';
import type * as Layer from 'effect/Layer';
import type { CONVERGE_CONTRACT } from '../converge-contract.ts';
import type {
  ConvergeEvent,
  ConvergeFailureReason,
  ConvergeNextAction,
  ConvergeOutcome,
  ConvergeRequest,
  LoweredStack,
  ResourcePhase,
} from '../converge-in-process.ts';

interface AppConfigurationReadAt3 {
  readonly rootInput: readonly { readonly path: readonly string[]; readonly value?: unknown }[];
}

interface BundleAt3 {
  readonly dir: string;
  readonly entry: string;
  readonly watch?: readonly string[];
}

type PlatformVariableReaderAt3 =
  | { readonly kind: 'field'; readonly service: string; readonly path: string }
  | { readonly kind: 'unread'; readonly node: string };

interface PreflightFindingsAt3 {
  readonly unset: readonly {
    readonly name: string;
    readonly readers: readonly PlatformVariableReaderAt3[];
    readonly commands: readonly string[];
  }[];
}

interface DeployedNodeAt3 {
  readonly address: string;
  readonly node: DeployedNode['node'];
  readonly entities: readonly {
    readonly kind: string;
    readonly id: string;
    readonly url?: string;
    readonly details?: Readonly<Record<string, string>>;
  }[];
}

interface DeploymentResultAt3 {
  readonly app: string;
  readonly nodes: readonly DeployedNodeAt3[];
  readonly findings: PreflightFindingsAt3;
}

interface LowerOptionsAt3 {
  readonly name: string;
  readonly environment?: string;
  readonly appConfigurationRead?: AppConfigurationReadAt3;
  readonly preparedNodeAddresses?: readonly string[];
  readonly bundles: Record<string, BundleAt3>;
  readonly state?: AlchemyStateLayer;
  readonly providers?: Layer.Layer<never>;
  readonly report?: (result: DeploymentResultAt3) => void;
  readonly unassembled?: readonly string[];
  readonly containers: ReadonlyMap<string, ContainerInstance>;
  readonly preflightPayloads: ReadonlyMap<string, string>;
  readonly findings?: PreflightFindingsAt3;
  readonly credentials?: CallerCredentials | undefined;
  readonly configDirectory?: string;
}

type DataLossCauseAt3 =
  | { readonly kind: 'removed' }
  | {
      readonly kind: 'replaced';
      readonly changes: readonly {
        readonly name: string;
        readonly from: string;
        readonly to: string;
      }[];
    }
  | { readonly kind: 'left-over' };

interface DataLossAt3 {
  readonly address: string;
  readonly kind: string;
  readonly platformId: string;
  readonly cause: DataLossCauseAt3;
  readonly deleteCommand?: string;
  readonly ids?: readonly string[];
  readonly idExample?: string;
}

interface StoredResourceAt3 {
  readonly id: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

interface DataResourceDescriptorAt3 {
  readonly kind: string;
  identify(resource: StoredResourceAt3): {
    readonly address: string;
    readonly platformId: string;
    readonly ids?: readonly string[];
  };
  deleteCommand?(resource: StoredResourceAt3): string | undefined;
  idExample?(id: string): string;
  readonly neverDeleted?: true;
}

interface ProtectedDataAt3 extends DataLossAt3 {
  readonly protection: 'in-use' | 'never-deleted';
}

type DataLossPolicyAt3 =
  | 'permitted'
  | {
      readonly resources: Readonly<Record<string, DataResourceDescriptorAt3>>;
      readonly approve: (losses: readonly DataLossAt3[]) => Promise<void>;
    };

interface ConvergeRequestAt3 {
  readonly operation: 'deploy' | 'destroy';
  readonly stack: LoweredStack;
  readonly stage: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly dataLoss: DataLossPolicyAt3;
  readonly signal?: AbortSignal | undefined;
  readonly onEvent?: ((event: ConvergeEvent) => void) | undefined;
  readonly output?: ((text: string) => void) | undefined;
}

type ConvergeOutcomeAt3 =
  | { readonly kind: 'applied' }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'failed'; readonly reasons: readonly ConvergeFailureReason[] }
  | { readonly kind: 'declined'; readonly error: unknown }
  | { readonly kind: 'data-at-risk'; readonly resources: readonly ProtectedDataAt3[] }
  | { readonly kind: 'refused'; readonly reason: 'already-running' | 'worker-thread' };

interface NextActionAt3 {
  readonly kind: 'run-command' | 'open-url' | 'user-choice' | 'edit-file' | 'done';
  readonly label: string;
  readonly command?: string;
  readonly commands?: readonly string[];
  readonly url?: string;
  readonly reason?: string;
}

interface ConvergeFailureReasonAt3 {
  readonly tag: string;
  readonly message: string;
  readonly code?: string;
  readonly summary?: string;
  readonly why?: string;
  readonly fix?: string;
  readonly nextActions?: readonly NextActionAt3[];
  readonly docsUrl?: string;
  readonly cause?: ConvergeFailureReasonAt3;
}

type ConvergeEventAt3 =
  | {
      readonly kind: 'resource';
      readonly fqn: string;
      readonly resourceType: string;
      readonly status: string;
      readonly phase: ResourcePhase;
      readonly message?: string | undefined;
    }
  | {
      readonly kind: 'log';
      readonly severity: 'info' | 'warn' | 'verbose';
      readonly text: string;
    };

test('converge contract 3 covers these shapes, unchanged', () => {
  expectTypeOf<typeof CONVERGE_CONTRACT>().toEqualTypeOf<3>();
  expectTypeOf<LowerOptions>().toEqualTypeOf<LowerOptionsAt3>();
  expectTypeOf<ConvergeRequest>().toEqualTypeOf<ConvergeRequestAt3>();
  expectTypeOf<ConvergeOutcome>().toEqualTypeOf<ConvergeOutcomeAt3>();
  expectTypeOf<ConvergeEvent>().toEqualTypeOf<ConvergeEventAt3>();
  expectTypeOf<DeploymentResult>().toEqualTypeOf<DeploymentResultAt3>();
  expectTypeOf<ConvergeFailureReason>().toEqualTypeOf<ConvergeFailureReasonAt3>();
  expectTypeOf<ConvergeNextAction>().toEqualTypeOf<EngineNextAction>();
  expectTypeOf<ResourcePhase>().toEqualTypeOf<'pending' | 'running' | 'done' | 'failed'>();
  expectTypeOf<typeof localTargetProviders>().toEqualTypeOf<
    (
      resolved: ReadonlyMap<string, LocalTargetDescriptor>,
      containers: ReadonlyMap<string, ContainerInstance>,
      devDir: string,
      plainVariableText: Readonly<Record<string, string>>,
      namedSecrets: Readonly<Record<string, string>>,
    ) => Layer.Layer<never>
  >();
  expectTypeOf<typeof devState>().toEqualTypeOf<() => AlchemyStateLayer>();
});
