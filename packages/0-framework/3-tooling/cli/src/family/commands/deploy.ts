/**
 * `deploy` — a result command that runs Alchemy's plan and apply in this
 * process and reports its progress as step events.
 */
import { platformVariableReaderText, type UnsetPlatformVariable } from '@internal/core/config';
import type { EngineEvent } from '@prisma/cli-engine';
import { defineCommand, flag } from '@prisma/cli-engine';
import { notOk, ok } from '@prisma/cli-engine/protocol';
import type { DeployedNodeSummary } from '../../deployment-summary.ts';
import { type Diagnostic, fixAsNextActions, toDiagnostic } from '../../diagnostic.ts';
import {
  DEFAULT_DEPLOY_ENVIRONMENT,
  type DeployEvent,
  type DeployStep,
} from '../../operations/deploy.ts';
import { SecretRedaction } from '../../redaction.ts';
import { unsetPlatformVariablesText } from '../../unset-platform-variables.ts';
import { withConsoleOnStderr } from '../console-to-stderr.ts';
import type { ComposerOperations } from '../family.ts';
import { composerSection } from '../section.ts';
import { toEngineError } from '../translate-error.ts';

const STEP_LABELS = {
  prepare: 'load config and app',
  assemble: 'assemble services',
  connect: 'connect to project and branch',
  preflight: 'check environment variables',
  apply: 'plan and apply',
  record: 'record result',
} as const;

function stepLabel(step: DeployStep): string {
  switch (step.name) {
    case 'assemble-service':
      return `assemble ${step.address}`;
    case 'apply-resource':
      return `${step.status} ${step.resourceId}`;
    default:
      return STEP_LABELS[step.name];
  }
}

function stepId(step: DeployStep): string {
  switch (step.name) {
    case 'assemble-service':
      return `deploy.assemble.${step.address}`;
    case 'apply-resource':
      return `deploy.apply.${step.resourceId}`;
    default:
      return `deploy.${step.name}`;
  }
}

function parentId(step: DeployStep): string | undefined {
  switch (step.name) {
    case 'assemble-service':
      return 'deploy.assemble';
    case 'apply-resource':
      return 'deploy.apply';
    default:
      return undefined;
  }
}

/** `850ms`, `12.3s`, `9m 35s`. */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${String(Math.floor(seconds / 60))}m ${String(seconds % 60)}s`;
}

/** The operation's events as engine events. The engine prints only `step`, so a finished step carries its duration in the text too. */
function toEngineEvent(event: DeployEvent): EngineEvent | undefined {
  if (event.kind === 'message') {
    return { kind: 'message', severity: event.severity, text: event.text };
  }
  if (event.kind === 'preflight-findings') {
    const text = unsetPlatformVariablesText(event.findings.unset);
    return text === undefined
      ? undefined
      : { kind: 'message', severity: 'warn', text, data: event.findings };
  }
  const id = stepId(event.step);
  if (event.kind === 'step-started') {
    const parent = parentId(event.step);
    return {
      kind: 'step-started',
      step: stepLabel(event.step),
      id,
      ...(parent === undefined ? {} : { parentId: parent }),
      ...(event.step.name === 'apply-resource'
        ? { data: { resourceType: event.step.resourceType } }
        : {}),
    };
  }
  return {
    kind: 'step-finished',
    step: `${stepLabel(event.step)} (${formatDuration(event.durationMs)})`,
    id,
    outcome: event.outcome,
    data: { ...event.data, durationMs: event.durationMs },
  };
}

/** The exit status of a deploy that succeeded but could not write its run report. */
const REPORT_UNWRITABLE_EXIT = 4;

/** What `deploy` returns: the app, and what each of its nodes became on the platform. */
export interface DeployResult {
  readonly app: { readonly name: string };
  readonly environment: string;
  readonly nodes: readonly DeployedNodeSummary[];
  readonly durationMs: number;
}

/** A platform variable no deploy step set: the deploy still converged, so it is a warning. */
function unsetVariableDiagnostic(variable: UnsetPlatformVariable): Diagnostic {
  return {
    code: 'DEPLOY.PLATFORM_VARIABLE_UNSET',
    severity: 'warn',
    summary: `The platform variable ${variable.name} has no value.`,
    ...(variable.readers.length === 0
      ? {}
      : { why: `It is ${variable.readers.map(platformVariableReaderText).join('; ')}.` }),
    nextActions: [
      ...variable.commands.map(
        (command) => ({ kind: 'run-command', label: `Set ${variable.name}`, command }) as const,
      ),
      ...fixAsNextActions(variable.advice),
    ],
    meta: { name: variable.name, readers: variable.readers },
  };
}

export const createDeployCommand = (operations: ComposerOperations) =>
  defineCommand({
    maturity: 'preview',
    streams: true,
    // A script must not read a deploy that is live as failed: retrying or rolling back would be wrong.
    exitCodes: { [REPORT_UNWRITABLE_EXIT]: 'Deployed, but the run report could not be written' },
    help: {
      summary: "Deploy the application whose root node is the entry module's default export.",
      examples: [
        '{bin} deploy',
        '{bin} deploy --environment staging',
        '{bin} deploy --entry other-module.ts',
      ],
    },
    args: {
      flags: {
        entry: flag.string({
          brief:
            "The file whose default export is the app's root, built with appRoot(...). " +
            'Overrides `entry` in the `deploy` section of prisma.config.ts.',
          placeholder: 'path',
        }),
        name: flag.string({
          brief:
            'Deploy the app under this name instead of the name its root module declares. A ' +
            'different name is a separate app on Prisma Cloud, with its own services, databases ' +
            "and buckets (default: the root module's name).",
          placeholder: 'name',
        }),
        environment: flag.string({
          brief:
            'The environment to deploy to. Any name other than production is a complete, ' +
            'isolated copy of the app, such as staging or one per pull request. A new one ' +
            'starts with empty databases and stays online until it is removed. To let someone ' +
            'try a change there, add sample data that shows the change working, directly in the ' +
            'database if the app cannot enter it. Then send them the URL and, if the app has a ' +
            'sign-in, a username and password that work there.',
          placeholder: 'name',
          default: DEFAULT_DEPLOY_ENVIRONMENT,
        }),
        report: flag.string({
          brief:
            "Write the deploy's outcome as JSON to this path — resources, preview URLs, and " +
            'the failure cause. Also settable as PRISMA_COMPOSER_REPORT_FILE.',
          placeholder: 'path',
        }),
        // Named for what a user reads in their target's console — a build —
        // not for this CLI's own `build` (a service's build adapter,
        // ADR-0005). Nothing else on this surface takes a build id.
        buildId: flag.string({
          brief:
            'Join the deploy record your CI already created rather than letting the target ' +
            'create one. Each target also reads its own environment variable for this; the ' +
            'flag wins.',
          placeholder: 'id',
        }),
      },
    },
    needs: { config: composerSection, credentials: true },
    handler: async (args, ctx) => {
      // Every Management API request the deploy makes goes through ctx.api,
      // which authenticates and refreshes; the workspace is the same
      // credential's.
      const credential = await ctx.activeCredential();
      const redaction = new SecretRedaction(process.env);
      const result = await withConsoleOnStderr(
        (text) => redaction.redact(text),
        () =>
          operations.deploy(
            {
              entry: args.flags.entry,
              config: ctx.config,
              name: args.flags.name,
              environment: args.flags.environment,
              cwd: ctx.cwd,
              reportPath: args.flags.report,
              reportId: args.flags.buildId,
              onEvent: (event) => {
                const engineEvent = toEngineEvent(event);
                if (engineEvent !== undefined) ctx.report(engineEvent);
              },
              signal: ctx.signal,
            },
            {
              credentials: {
                workspaceId: credential?.workspaceId,
                client: ctx.api,
              },
              redaction,
            },
          ),
      );
      if (!result.ok) {
        const { reportFailure } = result.failure;
        return notOk(
          toEngineError(
            result.failure,
            reportFailure === undefined ? [] : [toDiagnostic(reportFailure)],
          ),
        );
      }

      const { summary, durationMs, reportFailure } = result.value;
      const environment = args.flags.environment ?? DEFAULT_DEPLOY_ENVIRONMENT;
      const deployed: DeployResult = {
        app: { name: summary.app },
        environment,
        nodes: summary.nodes,
        durationMs,
      };
      for (const node of summary.nodes) {
        for (const entity of node.entities) {
          if (entity.url !== undefined) {
            ctx.report({ kind: 'endpoint', name: node.address, url: entity.url });
          }
        }
      }
      return ok(
        ctx.present(
          {
            data: deployed,
            exitCode: reportFailure === undefined ? 0 : REPORT_UNWRITABLE_EXIT,
            diagnostics: [
              ...summary.findings.unset.map(unsetVariableDiagnostic),
              ...(reportFailure === undefined ? [] : [toDiagnostic(reportFailure)]),
            ],
          },
          {
            human: (ui) => [
              {
                kind: 'summary',
                status: 'ok',
                text: `Deployed ${ui.emphasize(summary.app)} to ${environment} in ${formatDuration(durationMs)}.`,
              },
              {
                kind: 'table',
                columns: ['Address', 'Deployed'],
                rows: summary.nodes.map((node) => [
                  node.address,
                  node.entities.map((entity) => `${entity.kind} ${entity.id}`).join(', '),
                ]),
              },
            ],
            stdout: () =>
              summary.nodes.flatMap((node) =>
                node.entities.map((entity) => [node.address, entity.kind, entity.id, entity.url]),
              ),
            json: () => deployed,
            next: () => [],
          },
        ),
      );
    },
  });
