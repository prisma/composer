/**
 * What makes a `deploy` section valid, shared by the CLI's section validator and the programmatic operations.
 * It imports nothing from the CLI engine, because `@prisma/composer` must not depend on it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type AppRootNode, isNode } from '@internal/core';
import type {
  ConfigAdapter,
  ExtensionDescriptor,
  PrismaAppConfig,
  StateDescriptor,
} from '@internal/core/config';

/** Composer's configuration and the `prisma.config.ts` that declares it. */
export interface ComposerConfigSource {
  /** The `deploy` section: the `deploy` property of that file's default export. */
  readonly value: PrismaAppConfig;
  /** The declaring `prisma.config.ts`. A relative path resolves against the operation's `cwd`. */
  readonly file: string;
}

/** One reason a `deploy` section or its file is refused. */
export interface ConfigFinding {
  readonly code: `CONFIG.${string}`;
  readonly summary: string;
  readonly why?: string;
  readonly fix: string;
  readonly field?: string;
  /** The file the finding is about, when it is not the declaring `prisma.config.ts`. */
  readonly where?: string;
}

/** The section's name: the key of `prisma.config.ts`'s default export that holds Composer's configuration. */
export const SECTION_NAME = 'deploy';

/** The section's former name. A config that still uses it keeps working. */
export const FORMER_SECTION_NAME = 'composer';

const SECTION_FIX =
  "Write `deploy: defineConfig({ entry: './module.ts', extensions: [...], state: ... })` in prisma.config.ts, with `import { defineConfig } from '@prisma/composer/config'`.";

const MOVE_TO_SECTION_FIX = `${SECTION_FIX} If the project has a prisma-composer.config.ts, move its extensions and state into that section and delete the file.`;

const SECTION_IS_THE_ONLY_SOURCE =
  'Composer reads its configuration only from the `deploy` section of prisma.config.ts.';

const DESCRIPTOR_FIX =
  'Use the descriptor the extension factory returns, unchanged, instead of building one by hand.';

const RETIRED_FILE_NAMES = ['ts', 'mts', 'mjs', 'js'].map(
  (extension) => `prisma-composer.config.${extension}`,
);

export const sectionMissing: ConfigFinding = {
  code: 'CONFIG.SECTION_MISSING',
  summary: 'No loaded prisma.config.ts declares a `deploy` section.',
  why: `${SECTION_IS_THE_ONLY_SOURCE} A prisma-composer.config.ts file is no longer read.`,
  fix: MOVE_TO_SECTION_FIX,
};

/** What `prisma dev`'s converge worker throws when the file it imports declares no section. */
export function noSectionMessage(configFile: string): string {
  return `${configFile} declares no \`deploy\` section. Pass the prisma.config.ts that declares it.`;
}

/** A config file whose default export sets both `deploy` and `composer`. */
export function sectionTwice(configFile: string): ConfigFinding {
  return {
    code: 'CONFIG.SECTION_TWICE',
    summary: `${configFile} sets both \`deploy\` and \`composer\`, so it declares Composer's section twice.`,
    why: '`composer` is the former name of the `deploy` section.',
    fix: 'Keep `deploy` and delete `composer`.',
    where: configFile,
  };
}

/**
 * The section a config file's default export declares, under `deploy` or under its former name `composer`;
 * `undefined` when it declares neither. A host that loads prisma.config.ts itself reads the section with this, so both names work there too.
 */
export function readSection(
  exported: unknown,
  configFile: string,
):
  | { readonly ok: true; readonly section: unknown }
  | { readonly ok: false; readonly finding: ConfigFinding } {
  if (!isObject(exported)) return { ok: true, section: undefined };
  const current = exported[SECTION_NAME];
  const former = exported[FORMER_SECTION_NAME];
  if (current !== undefined && former !== undefined) {
    return { ok: false, finding: sectionTwice(configFile) };
  }
  return { ok: true, section: current ?? former };
}

export function configFileMissing(file: string): ConfigFinding {
  return {
    code: 'CONFIG.FILE_MISSING',
    summary: `${file} does not exist.`,
    fix: 'Pass the path of the prisma.config.ts that declares the `deploy` section.',
    where: file,
  };
}

/** A prisma-composer.config.* beside the declaring file would otherwise be silently ignored. */
/** The path with symlinks resolved; the path itself when it cannot be resolved, so the check never throws. */
function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function retiredFileFinding(configFile: string): ConfigFinding | undefined {
  const directory = path.dirname(realPath(configFile));
  const found = RETIRED_FILE_NAMES.map((name) => path.join(directory, name)).find((file) =>
    fs.existsSync(file),
  );
  if (found === undefined) return undefined;
  return {
    code: 'CONFIG.FILE_RETIRED',
    summary: `${found} is no longer read.`,
    why: SECTION_IS_THE_ONLY_SOURCE,
    fix: MOVE_TO_SECTION_FIX,
    where: found,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExtensionDescriptor(value: unknown): value is ExtensionDescriptor {
  return (
    isObject(value) &&
    typeof value['id'] === 'string' &&
    value['id'].length > 0 &&
    isObject(value['nodes'])
  );
}

function isStateDescriptor(value: unknown): value is StateDescriptor {
  return (
    isObject(value) &&
    typeof value['extension'] === 'string' &&
    typeof value['create'] === 'function'
  );
}

const stateInvalid: ConfigFinding = {
  code: 'CONFIG.FIELD_INVALID',
  summary:
    '`deploy.state` must be a state descriptor with a string `extension` and a `create` function.',
  fix: 'Set `state` to the state descriptor an extension provides, e.g. `state: prismaState()`.',
  field: 'state',
};

const SECTION_FIELDS: ReadonlySet<string> = new Set([
  'app',
  'entry',
  'extensions',
  'state',
  'config',
  'secrets',
]);

const entryInvalid: ConfigFinding = {
  code: 'CONFIG.FIELD_INVALID',
  summary:
    '`deploy.entry` must be a non-empty string: the path to the module whose default export is the app.',
  fix: "Set `entry` to that module's path, relative to prisma.config.ts, e.g. `entry: './module.ts'`.",
  field: 'entry',
};

const appInvalid: ConfigFinding = {
  code: 'CONFIG.FIELD_INVALID',
  summary: "`deploy.app` must be the app's root, built with appRoot().",
  fix: "Set `app` to `appRoot('name', ({ provision }) => { ... })`, imported from '@prisma/composer'.",
  field: 'app',
};

const appAndEntry: ConfigFinding = {
  code: 'CONFIG.APP_AND_ENTRY',
  summary: 'The `deploy` section sets both `app` and `entry`, so it names two app roots.',
  fix: 'Keep one: `app` holds the root in prisma.config.ts, `entry` names the module that default-exports it.',
  field: 'entry',
};

/** Neither the section's `app` or `entry` nor an override names the app. */
export const entryMissing: ConfigFinding = {
  code: 'CONFIG.ENTRY_MISSING',
  summary: 'No app root is set, so there is no app to load.',
  why: 'The app root is built with appRoot(...). The section holds it as `app`, or names the module that default-exports it as `entry`.',
  fix: "Set `app: appRoot(...)` or `entry: './module.ts'` in the `deploy` section of prisma.config.ts, or pass `--entry <path>` (the `entry` input when calling @prisma/composer/control).",
  field: 'entry',
};

function unknownField(key: string): ConfigFinding {
  return {
    code: 'CONFIG.FIELD_UNKNOWN',
    summary: `The \`deploy\` section has no field \`${key}\`.`,
    fix:
      key === SECTION_NAME || key === FORMER_SECTION_NAME
        ? 'Pass the `deploy` property of the prisma.config.ts export, not the whole export. The section takes only `app`, `entry`, `extensions`, `state`, `config` and `secrets`.'
        : `Remove \`${key}\`. The section takes only \`app\`, \`entry\`, \`extensions\`, \`state\`, \`config\` and \`secrets\`.`,
    field: key,
  };
}

function checkExtensions(value: unknown): {
  findings: ConfigFinding[];
  extensions: ExtensionDescriptor[];
} {
  if (!Array.isArray(value)) {
    return {
      extensions: [],
      findings: [
        {
          code: 'CONFIG.FIELD_INVALID',
          summary: '`deploy.extensions` must be an array of extension descriptors.',
          fix: 'Set `extensions` to the descriptors your extensions provide, e.g. `extensions: [nodeBuild()]`.',
          field: 'extensions',
        },
      ],
    };
  }

  const findings: ConfigFinding[] = [];
  const extensions: ExtensionDescriptor[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const field = `extensions[${index}]`;
    if (!isObject(entry)) {
      findings.push({
        code: 'CONFIG.FIELD_INVALID',
        summary: `\`deploy.${field}\` must be an extension descriptor object.`,
        fix: 'Put the descriptor an extension factory returns here, e.g. `nodeBuild()`, not the factory itself.',
        field,
      });
      continue;
    }
    const id = entry['id'];
    if (typeof id !== 'string' || id.length === 0) {
      findings.push({
        code: 'CONFIG.FIELD_INVALID',
        summary: `\`deploy.${field}.id\` must be a non-empty string (the extension package name).`,
        fix: DESCRIPTOR_FIX,
        field: `${field}.id`,
      });
    } else if (seen.has(id)) {
      findings.push({
        code: 'CONFIG.EXTENSION_DUPLICATE',
        summary: `Extension "${id}" is listed more than once in \`deploy.extensions\`.`,
        fix: `Remove the repeated "${id}" entry from \`extensions\`.`,
        field: `${field}.id`,
      });
    } else {
      seen.add(id);
    }
    if (!isObject(entry['nodes'])) {
      findings.push({
        code: 'CONFIG.FIELD_INVALID',
        summary: `\`deploy.${field}.nodes\` must be an object (the node-ID → control registry).`,
        fix: DESCRIPTOR_FIX,
        field: `${field}.nodes`,
      });
    }
    if (isExtensionDescriptor(entry)) extensions.push(entry);
  }
  return { findings, extensions };
}

export function isAppRoot(value: unknown): value is AppRootNode {
  return isNode(value) && value.kind === 'module' && value.isRoot();
}

function isAdapterList(value: unknown): value is readonly ConfigAdapter[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'function');
}

function checkAdapters(list: 'config' | 'secrets', value: unknown): ConfigFinding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    return [
      {
        code: 'CONFIG.FIELD_INVALID',
        summary: `\`deploy.${list}\` must be an array of adapters.`,
        fix: `Set \`${list}\` to a list of adapters, e.g. \`${list}: [dotenv(), environmentVariables()]\`, imported from '@prisma/composer/config'.`,
        field: list,
      },
    ];
  }
  return value.flatMap((entry, index): ConfigFinding[] =>
    typeof entry === 'function'
      ? []
      : [
          {
            code: 'CONFIG.FIELD_INVALID',
            summary: `\`deploy.${list}[${index}]\` must be an adapter: a function that receives the environment and returns its values.`,
            fix: 'Put an adapter here, e.g. `dotenv()`.',
            field: `${list}[${index}]`,
          },
        ],
  );
}

function checkFields(section: Record<string, unknown>): CheckedSection {
  if (Object.hasOwn(section, 'configPath')) {
    return {
      ok: false,
      findings: [
        {
          code: 'CONFIG.FIELD_RETIRED',
          summary:
            '`deploy.configPath` is no longer supported: prisma-composer.config.ts is no longer read.',
          why: SECTION_IS_THE_ONLY_SOURCE,
          fix: `Replace \`configPath\` with the section itself. ${MOVE_TO_SECTION_FIX}`,
          field: 'configPath',
        },
      ],
    };
  }

  const wholeExport = [SECTION_NAME, FORMER_SECTION_NAME].find((key) =>
    Object.hasOwn(section, key),
  );
  if (wholeExport !== undefined) return { ok: false, findings: [unknownField(wholeExport)] };

  const findings = Object.keys(section)
    .filter((key) => !SECTION_FIELDS.has(key))
    .map(unknownField);

  const checked = checkExtensions(section['extensions']);
  findings.push(...checked.findings);

  const state = section['state'];
  if (!isStateDescriptor(state)) findings.push(stateInvalid);

  const entry = section['entry'];
  const entryValid = entry === undefined || (typeof entry === 'string' && entry.length > 0);
  if (!entryValid) findings.push(entryInvalid);

  const app = section['app'];
  if (app !== undefined && !isAppRoot(app)) findings.push(appInvalid);
  if (app !== undefined && entry !== undefined) findings.push(appAndEntry);

  const config = section['config'];
  const secrets = section['secrets'];
  findings.push(...checkAdapters('config', config), ...checkAdapters('secrets', secrets));

  const [first, ...rest] = findings;
  if (
    first === undefined &&
    isStateDescriptor(state) &&
    entryValid &&
    (app === undefined || isAppRoot(app)) &&
    (config === undefined || isAdapterList(config)) &&
    (secrets === undefined || isAdapterList(secrets))
  ) {
    return {
      ok: true,
      value: {
        extensions: checked.extensions,
        state,
        ...(app === undefined ? {} : { app }),
        ...(entry === undefined ? {} : { entry }),
        ...(config === undefined ? {} : { config }),
        ...(secrets === undefined ? {} : { secrets }),
      },
    };
  }
  return { ok: false, findings: [first ?? stateInvalid, ...rest] };
}

export type CheckedSection =
  | { readonly ok: true; readonly value: PrismaAppConfig }
  | { readonly ok: false; readonly findings: readonly [ConfigFinding, ...ConfigFinding[]] };

/**
 * Checks the fields that identify each descriptor and returns the descriptors as the config file's own objects.
 * Never throws: a section's values are user code, and a throwing getter or Proxy trap becomes a finding.
 */
function checkComposerSection(raw: unknown): CheckedSection {
  if (!isObject(raw)) {
    return {
      ok: false,
      findings: [
        {
          code: 'CONFIG.FIELD_INVALID',
          summary: 'The `deploy` section of prisma.config.ts must be an object.',
          fix: SECTION_FIX,
        },
      ],
    };
  }
  try {
    return checkFields({ ...raw });
  } catch (cause) {
    return {
      ok: false,
      findings: [
        {
          code: 'CONFIG.FIELD_INVALID',
          summary: 'The `deploy` section of prisma.config.ts could not be read.',
          why: `Reading it threw: ${cause instanceof Error ? cause.message : String(cause)}`,
          fix: SECTION_FIX,
        },
      ],
    };
  }
}

/**
 * The whole check, shared by the section validator and the programmatic operations so both report the same findings in the same order: the retired file beside the declaring `configFile` (resolved through symlinks), then every field finding.
 */
export function checkComposerConfig(raw: unknown, configFile: string): CheckedSection {
  const retired = retiredFileFinding(configFile);
  const checked = checkComposerSection(raw);
  if (retired === undefined) return checked;
  return { ok: false, findings: checked.ok ? [retired] : [retired, ...checked.findings] };
}
