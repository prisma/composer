/** The arktype types the published JSON Schemas are written from, at build only: nothing the family loads may import this module, so arktype stays out of `prisma`. */
import { ENTITY_KINDS } from '@internal/lowering/deployed';
import { type } from 'arktype';
import { OUTPUT_SCHEMA_FILES, RUN_REPORT_SCHEMA_FILE } from './schema-files.ts';

const NOT_PROMISED = 'Text written for people. Not promised: it may change in any release.';

const openSet = (what: string, known: readonly string[]) =>
  type('string').describe(
    `${what} Known values: ${known.join(', ')}. An open set: a reader must expect new values.`,
  );

const entityType = (kind: string, known: readonly string[]) =>
  type({
    kind: openSet(kind, known),
    id: 'string',
    'url?': type('string').describe('Where it answers, when the address is public.'),
    'details?': 'Record<string, string>',
  });

const deployedNodeType = type({
  address: 'string',
  entities: entityType(
    'What the node became on the platform, as the deploy target names it. Known on Prisma Cloud.',
    Object.values(ENTITY_KINDS).filter((kind) => kind !== ENTITY_KINDS.project),
  ).array(),
});

export const deployResultType = type({
  app: { name: 'string' },
  environment: 'string',
  nodes: deployedNodeType.array(),
  durationMs: type('number').describe('How long the whole deploy took, in milliseconds.'),
});

export const deployListResultType = type({
  nodes: type({
    address: 'string',
    kind: openSet('What the node is.', ['module', 'service', 'database', 'bucket', 'public-url']),
    entities: entityType(
      'What the node has on the platform now. Known on Prisma Cloud. The root has the Project.',
      Object.values(ENTITY_KINDS),
    ).array(),
    'note?': type('string').describe(
      `What a person needs to know that the other fields do not say. ${NOT_PROMISED}`,
    ),
  }).array(),
});

export const devResultType = type({});

export const devUrlResultType = type({
  address: 'string',
  kind: openSet("What the node is, in its target's words.", ['service', 'database', 'bucket']),
  url: type('string').describe(
    "A service's URL, a database's connection string, or a bucket's S3 endpoint plus `/<bucket>`.",
  ),
  status: openSet("The node's status.", ['running']),
  'runs?': "'artifact' | 'dev-server'",
});

export const devStopResultType = type({
  app: { name: 'string' },
  environment: 'string',
  stopped: type({
    address: 'string',
    kind: openSet('What the node is.', ['service', 'database', 'bucket']),
  }).array(),
});

const emulatorKind = openSet("What the emulator's instances are.", [
  'service',
  'database',
  'bucket',
]);

export const emulatorListResultType = type({
  emulators: type({
    kind: emulatorKind,
    running: 'boolean',
    'url?': type('string').describe("The emulator's admin URL. Absent when it is not running."),
    'instances?': type({
      id: 'string',
      kind: emulatorKind,
      url: 'string',
      status: openSet("The instance's status.", ['running', 'stopped']),
      labels: 'Record<string, string>',
    })
      .array()
      .describe(
        'Absent when the emulator runs but could not be listed; empty when it is not running.',
      ),
  }).array(),
});

const nextActionType = type({
  kind: openSet('What the action asks for.', [
    'run-command',
    'open-url',
    'user-choice',
    'edit-file',
    'done',
  ]),
  label: type('string').describe(NOT_PROMISED),
  'command?': 'string',
  'commands?': 'string[]',
  'url?': 'string',
  'reason?': 'string',
});

export const diagnosticType = type({
  code: type('string').describe(
    'A stable dotted code, NAMESPACE.SUBCODE. An open set: a reader must expect new codes.',
  ),
  severity: "'error' | 'warn' | 'info'",
  summary: type('string').describe(NOT_PROMISED),
  'why?': type('string').describe(NOT_PROMISED),
  nextActions: nextActionType.array(),
  'where?': { 'path?': 'string', 'line?': 'number' },
  'meta?': 'Record<string, unknown>',
  docsUrl: 'string',
});

export const runReportType = type({
  version: type('3').describe('Changes when a change would break a reader of this shape.'),
  outcome: "'succeeded' | 'failed'",
  'app?': type({ name: 'string' }).describe(
    'Absent when the deploy failed before it knew what it deployed.',
  ),
  environment: 'string',
  nodes: deployedNodeType.array(),
  'failure?': diagnosticType.describe(
    "The deploy's error, as `prisma` prints a diagnostic. A failed converge's errors are in `meta.reasons`. Absent when the deploy succeeded.",
  ),
});

/** Each published file, and the type it is written from. */
export const SCHEMA_FILES = {
  [OUTPUT_SCHEMA_FILES.deploy]: deployResultType,
  [OUTPUT_SCHEMA_FILES['deploy list']]: deployListResultType,
  [OUTPUT_SCHEMA_FILES.dev]: devResultType,
  [OUTPUT_SCHEMA_FILES['dev url']]: devUrlResultType,
  [OUTPUT_SCHEMA_FILES['dev stop']]: devStopResultType,
  [OUTPUT_SCHEMA_FILES['emulator list']]: emulatorListResultType,
  [RUN_REPORT_SCHEMA_FILE]: runReportType,
} as const;

/** Each published file and the JSON Schema written into it. */
export function schemaDocuments(): [file: string, schema: unknown][] {
  return Object.entries(SCHEMA_FILES).map(([file, schema]) => [file, schema.toJsonSchema()]);
}
