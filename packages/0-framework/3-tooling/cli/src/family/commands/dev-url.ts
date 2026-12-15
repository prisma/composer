/**
 * `dev url <address>` — where a node that `prisma dev` runs from this
 * directory answers locally, in the environment named. A data command: the
 * URL is its stdout line, so `$(prisma dev url shop.gateway)` is the URL alone.
 */
import { defineCommand, flag, positional } from '@prisma/cli-engine';
import { notOk, ok } from '@prisma/cli-engine/protocol';
import type { DevUrl } from '../../operations/dev-current.ts';
import { DEV_ENVIRONMENT } from '../../operations/shared.ts';
import type { ComposerOperations } from '../family.ts';
import { composerSection } from '../section.ts';
import { toEngineError } from '../translate-error.ts';

/** What `dev url` returns: the control operation's `DevUrl`, with its `state` named `status`. */
export type DevUrlResult = Omit<DevUrl, 'state'> & { readonly status: string };

export const createDevUrlCommand = (operations: ComposerOperations) =>
  defineCommand({
    outputSchema: '@prisma/composer-cli/cli/dev-url-output.schema.json',
    help: {
      summary:
        'Print the local URL of a node (a service, database or bucket in your app) that ' +
        "`prisma dev` runs from this directory: a service's HTTP URL, a database's connection " +
        "string, or a bucket's S3 address.",
      description:
        'The app is the first name of the address, and the environment is dev unless ' +
        '--environment names another. Reads what `prisma dev` recorded for that app and ' +
        'environment in this directory and starts nothing, so run it while `prisma dev` is ' +
        'running; a node that is not running is an error. ' +
        'The URL alone goes to stdout, so a script can use it directly: ' +
        'curl "$(prisma dev url shop.gateway)". With --json, stdout carries the full result instead.',
      examples: [
        '{bin} dev url shop.gateway',
        '{bin} dev url shop.gateway --environment test',
        '{bin} dev url shop.catalog.database --json',
      ],
    },
    args: {
      positionals: {
        address: positional.string({
          brief:
            "The node's address: the app name, then the names down to the node, with dots " +
            'between them, such as shop.catalog.database.',
          placeholder: 'address',
        }),
      },
      flags: {
        environment: flag.string({
          brief: 'The environment whose local copy to read.',
          placeholder: 'name',
          default: DEV_ENVIRONMENT,
        }),
      },
    },
    needs: { config: composerSection },
    handler: async (args, ctx) => {
      const result = await operations.devUrl({
        config: ctx.config,
        address: args.positionals.address,
        environment: args.flags.environment,
        cwd: ctx.cwd,
      });
      if (!result.ok) return notOk(toEngineError(result.failure));
      const { state, ...rest } = result.value;
      const node: DevUrlResult = { ...rest, status: state };
      return ok(
        ctx.present(
          { data: node },
          {
            human: (ui) => [
              {
                kind: 'summary',
                status: 'ok',
                text: `The ${node.kind} ${ui.emphasize(node.address)} is ${node.status} at ${node.url}`,
              },
            ],
            stdout: () => [[node.url]],
            json: () => node,
            next: () => [],
          },
        ),
      );
    },
  });
