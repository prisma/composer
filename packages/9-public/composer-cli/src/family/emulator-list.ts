/**
 * `emulator list` — every local emulator on this machine and every
 * instance it holds. It needs no project and no config. The listing comes
 * from the Prisma Cloud domain, so the command is assembled into the
 * family here, where both domains may be imported.
 */

import { toEngineError } from '@internal/cli/family';
import type { EmulatorKind, EmulatorList, EmulatorListing } from '@internal/dev-emulators';
import type { CliStructuredError as ComposerError } from '@internal/foundation/errors';
import type { Result } from '@internal/foundation/result';
import { defineCommand } from '@prisma/cli-engine';
import { type Diagnostic, notOk, ok } from '@prisma/cli-engine/protocol';

export type ListEmulators = () => Promise<Result<EmulatorList, ComposerError>>;

/** Loaded on first use, so nothing of the emulators' clients loads with the family. */
export const listEmulators: ListEmulators = async () =>
  (await import('@internal/dev-emulators')).listEmulators();

const EMULATOR_NAMES = {
  service: 'Service emulator',
  database: 'Database emulator',
  bucket: 'Bucket emulator',
} as const;

/** The node, directory and environment that started an instance, when Composer's labels say. */
function startedBy(labels: Readonly<Record<string, string>>): string | undefined {
  const address = labels['composer.address'];
  const directory = labels['composer.directory'];
  const environment = labels['composer.environment'];
  if (address === undefined) return undefined;
  const where = directory === undefined ? address : `${address} in ${directory}`;
  return environment === undefined ? where : `${where} (${environment})`;
}

function labelOf(emulator: EmulatorListing, dim: (text: string) => string): string {
  const name = EMULATOR_NAMES[emulator.kind];
  if (!emulator.running || emulator.url === null) return `${name} ${dim('(not running)')}`;
  if (emulator.error !== null) {
    return `${name} at ${emulator.url}: could not list its instances (${emulator.error.code}: ${emulator.error.message})`;
  }
  return `${name} at ${emulator.url}`;
}

function statusOf(emulator: EmulatorListing): 'ok' | 'info' | 'error' {
  if (emulator.error !== null) return 'error';
  return emulator.running ? 'ok' : 'info';
}

export interface ListedInstance {
  readonly id: string;
  readonly kind: EmulatorKind;
  readonly url: string;
  readonly status: string;
  readonly labels: Readonly<Record<string, string>>;
}

/** `url` is absent when the emulator is not running, and `instances` when it runs but could not be listed. */
export interface ListedEmulator {
  readonly kind: EmulatorKind;
  readonly running: boolean;
  readonly url?: string;
  readonly instances?: readonly ListedInstance[];
}

/** What `emulator list` returns. */
export interface EmulatorListResult {
  readonly emulators: readonly ListedEmulator[];
}

function listedEmulator(emulator: EmulatorListing): ListedEmulator {
  return {
    kind: emulator.kind,
    running: emulator.running,
    ...(emulator.url === null ? {} : { url: emulator.url }),
    ...(emulator.error === null
      ? {
          instances: emulator.instances.map(({ state, ...instance }) => ({
            ...instance,
            status: state,
          })),
        }
      : {}),
  };
}

/** A running emulator that could not be listed, as a warning: the others were listed. */
function unlistedDiagnostic(emulator: EmulatorListing): Diagnostic[] {
  if (emulator.error === null) return [];
  return [
    {
      code: emulator.error.code,
      severity: 'warn',
      summary: `The ${emulator.kind} emulator could not list its instances: ${emulator.error.message}`,
      nextActions: [],
      meta: { emulator: emulator.kind },
    },
  ];
}

export const createEmulatorListCommand = (list: ListEmulators) =>
  defineCommand({
    outputSchema: '@prisma/composer-cli/cli/emulator-list-output.schema.json',
    help: {
      summary:
        'List the local emulators on this machine — the programs `prisma dev` starts to run ' +
        'services, databases and S3-compatible buckets without Prisma Cloud — with every ' +
        'instance each one holds.',
      description:
        'Needs no project: it shows every directory’s instances. An emulator that is not ' +
        'running is listed with no instances, and one that runs but cannot be listed is ' +
        'shown with the error, which is also a warning. Each instance’s labels say which directory, ' +
        'app, node and environment started it. A stopped instance keeps its port and data ' +
        'until it is deleted.',
      examples: ['{bin} emulator list', '{bin} emulator list --json'],
    },
    args: {},
    handler: async (_args, ctx) => {
      const result = await list();
      if (!result.ok) return notOk(toEngineError(result.failure));
      const { emulators } = result.value;
      const listed: EmulatorListResult = { emulators: emulators.map(listedEmulator) };
      return ok(
        ctx.present(
          { data: listed, diagnostics: emulators.flatMap(unlistedDiagnostic) },
          {
            human: (ui) => [
              {
                kind: 'tree',
                roots: emulators.map((emulator) => ({
                  label: labelOf(emulator, ui.dim),
                  status: statusOf(emulator),
                  children: emulator.instances.map((instance) => {
                    const by = startedBy(instance.labels);
                    return {
                      label: [
                        instance.id,
                        instance.url,
                        instance.state,
                        ...(by ? [ui.dim(by)] : []),
                      ].join('  '),
                    };
                  }),
                })),
              },
            ],
            stdout: () =>
              emulators.flatMap((emulator) =>
                emulator.instances.map((instance) => [
                  emulator.kind,
                  instance.id,
                  instance.url,
                  instance.state,
                  instance.labels['composer.address'],
                  instance.labels['composer.directory'],
                  instance.labels['composer.environment'],
                ]),
              ),
            json: () => listed,
            next: () => [],
          },
        ),
      );
    },
  });
