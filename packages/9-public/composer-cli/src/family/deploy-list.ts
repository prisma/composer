/**
 * `deploy list` — every node an app has deployed in an environment, with the
 * platform rows each one deployed to. It reads the environment's application
 * topology and the Branch's rows on Prisma Cloud, so the command is
 * assembled into the family here, where both domains may be imported.
 */

import { composerSection, DEFAULT_DEPLOY_ENVIRONMENT, toEngineError } from '@internal/cli/family';
import type { CliStructuredError as ComposerError } from '@internal/foundation/errors';
import type { Result } from '@internal/foundation/result';
import { defineCommand, flag } from '@prisma/cli-engine';
import { notOk, ok } from '@prisma/cli-engine/protocol';
import type { DeployListNode } from './deploy-list-nodes.ts';
import type { ListDeployedInput } from './list-deployed.ts';

export type ListDeployed = (
  input: ListDeployedInput,
) => Promise<Result<readonly DeployListNode[], ComposerError>>;

/** What `deploy list` returns. */
export interface DeployListResult {
  readonly nodes: readonly DeployListNode[];
}

/** Loaded on first use, so nothing of the Management API reads loads with the family. */
export const listDeployed: ListDeployed = async (input) =>
  (await import('./list-deployed.ts')).listDeployed(input);

export const createDeployListCommand = (list: ListDeployed) =>
  defineCommand({
    maturity: 'preview',
    help: {
      summary:
        'List every node the app has deployed in an environment, with the platform resources it deployed to.',
      description:
        'Reads the application topology the last deploy recorded for the environment, and finds ' +
        'each node’s service, database, bucket or custom domain on Prisma Cloud. The root node is ' +
        'the Project. A node with nothing on the platform, such as a module, lists none. ' +
        'A public URL whose hostname is not serving yet has no URL, and its note says what to do. ' +
        'Each line on stdout is one resource: the node’s address, the resource’s kind, its ID ' +
        'and its URL, as `prisma deploy` prints them.',
      examples: [
        '{bin} deploy list',
        '{bin} deploy list --environment staging',
        '{bin} deploy list --json',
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
            'List the app deployed under this name instead of the name its root module ' +
            "declares (default: the root module's name).",
          placeholder: 'name',
        }),
        environment: flag.string({
          brief: 'The environment to list.',
          placeholder: 'name',
          default: DEFAULT_DEPLOY_ENVIRONMENT,
        }),
      },
    },
    needs: { config: composerSection, credentials: true },
    handler: async (args, ctx) => {
      const credential = await ctx.activeCredential();
      const result = await list({
        config: ctx.config,
        entry: args.flags.entry,
        name: args.flags.name,
        environment: args.flags.environment ?? DEFAULT_DEPLOY_ENVIRONMENT,
        cwd: ctx.cwd,
        workspaceId: credential?.workspaceId,
        client: ctx.api,
      });
      if (!result.ok) return notOk(toEngineError(result.failure));
      const nodes = result.value;
      const listed: DeployListResult = { nodes };
      return ok(
        ctx.present(
          { data: listed },
          {
            human: () => {
              const noted = nodes.some((node) => node.note !== undefined);
              return [
                {
                  kind: 'table',
                  columns: ['Address', 'Kind', 'Deployed', ...(noted ? ['Note'] : [])],
                  rows: nodes.map((node) => [
                    node.address,
                    node.kind,
                    node.entities
                      .map((entity) =>
                        [
                          entity.kind,
                          entity.id,
                          ...(entity.url === undefined ? [] : [entity.url]),
                        ].join(' '),
                      )
                      .join(', '),
                    ...(noted ? [node.note ?? ''] : []),
                  ]),
                },
              ];
            },
            stdout: () =>
              nodes.flatMap((node) =>
                node.entities.map((entity) => [node.address, entity.kind, entity.id, entity.url]),
              ),
            json: () => listed,
            next: () => [],
          },
        ),
      );
    },
  });
