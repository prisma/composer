/**
 * The shapes a script reads from these commands' `--json` results and from the
 * deploy report, as arktype types. scripts/write-schema-files.ts writes their
 * JSON Schemas into dist/cli/ at build; nothing the family loads imports this
 * module. test/schemas.test-d.ts holds each type equal to the TypeScript
 * type it describes.
 *
 * Every object accepts keys it does not declare, so a later release may add a
 * field. A set a reader must expect to grow is any string, with its known
 * values in the description.
 */
import { type } from 'arktype';

const NOT_PROMISED = 'Text written for people. Not promised: it may change in any release.';

const openSet = (what: string, known: readonly string[]) =>
  type('string').describe(
    `${what} Known values: ${known.join(', ')}. An open set: a reader must expect new values.`,
  );

const entityType = type({
  kind: openSet('What the node became on the platform, as the target names it.', [
    'compute-service',
    'postgres-database',
    'bucket',
    'public-url',
  ]),
  id: 'string',
  'url?': type('string').describe('Where it answers, when the address is public.'),
  'details?': 'Record<string, string>',
});

const deployedNodeType = type({
  address: 'string',
  entities: entityType.array(),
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
    kind: openSet('What the node is.', ['module', 'service', 'database', 'bucket']),
    entities: type({
      kind: openSet('What the node deployed to on the platform.', [
        'project',
        'compute-service',
        'postgres-database',
        'bucket',
      ]),
      id: 'string',
      'url?': 'string',
    }).array(),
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

export const deployReportType = type({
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
  'deploy-output.schema.json': deployResultType,
  'deploy-list-output.schema.json': deployListResultType,
  'dev-output.schema.json': devResultType,
  'dev-url-output.schema.json': devUrlResultType,
  'dev-stop-output.schema.json': devStopResultType,
  'emulator-list-output.schema.json': emulatorListResultType,
  'deploy-report.schema.json': deployReportType,
} as const;
