/**
 * Pipeline step 2 (deploy-cli.md § The pipeline): import the app's root with the runtime's own
 * loader, from the entry module or from the `deploy` section's `app` in `prisma.config.ts`.
 */
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AppRootNode, ModuleNode } from '@internal/core';
import { isNode } from '@internal/core';
import { blindCast } from '@internal/foundation/casts';
import { CliStructuredError } from '@internal/foundation/errors';
import { isAppRoot, noSectionMessage, readSection } from './composer-config.ts';
import { recordAppFiles, registerEntryResolution } from './entry-resolution.ts';
import { explainJsxLoadError } from './jsx-load-error.ts';

export interface LoadedApp {
  /** Where the root came from: an entry module's default export, or the `deploy` section's `app`. */
  readonly from: 'entry' | 'section';
  /** The resolved absolute path to the module the root was read from: the entry, or prisma.config.ts. */
  readonly path: string;
  readonly root: ModuleNode | AppRootNode;
  /** The app definition files: that module and every other app file (outside `node_modules`) this import loaded for the first time. A later import of a cached module yields only the module itself. */
  readonly files: readonly string[];
}

interface Unloadable {
  readonly code: 'COMPOSE.ENTRY_UNLOADABLE' | 'COMPOSE.CONFIG_UNLOADABLE';
  readonly what: string;
  readonly fix: string | undefined;
}

async function importRecorded(
  resolvedPath: string,
  unloadable: Unloadable,
  recorded: Set<string> | undefined,
): Promise<{ readonly mod: unknown; readonly files: readonly string[] }> {
  registerEntryResolution();
  try {
    const { value, files } = await recordAppFiles(
      () => import(pathToFileURL(resolvedPath).href),
      recorded,
    );
    return { mod: value, files };
  } catch (error) {
    const explained = explainJsxLoadError(error, resolvedPath);
    if (explained !== undefined) {
      throw new CliStructuredError(unloadable.code, explained.summary, {
        why: explained.why,
        fix: explained.fix,
        where: { path: resolvedPath },
        cause: error,
      });
    }
    throw new CliStructuredError(
      unloadable.code,
      `Failed to import ${unloadable.what} "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      {
        ...(unloadable.fix === undefined ? {} : { fix: unloadable.fix }),
        where: { path: resolvedPath },
        cause: error,
      },
    );
  }
}

function defaultExport(mod: unknown): unknown {
  return blindCast<
    { default?: unknown },
    'a dynamically-imported module namespace object; only its default export is read here, and the callers check what it holds at run time'
  >(mod).default;
}

/**
 * `unloadableFix`, when given, says where the path came from, so a wrong path names its source.
 * `recorded` receives each app file the import loads, so a caller has them when it throws.
 */
export async function loadEntry(
  entryArg: string,
  cwd: string,
  unloadableFix?: string,
  recorded?: Set<string>,
): Promise<LoadedApp> {
  const resolvedPath = path.resolve(cwd, entryArg);
  const { mod, files } = await importRecorded(
    resolvedPath,
    { code: 'COMPOSE.ENTRY_UNLOADABLE', what: 'entry module', fix: unloadableFix },
    recorded,
  );
  const root = defaultExport(mod);

  if (isNode(root) && root.kind === 'service') {
    throw new CliStructuredError(
      'COMPOSE.ROOT_NOT_MODULE',
      `The entry "${resolvedPath}" default-exports a service. The app's root must be a module, built with appRoot().`,
      {
        fix: "Provision the service inside a root, e.g. export default appRoot('name', ({ provision }) => { provision(service); }).",
        where: { path: resolvedPath },
      },
    );
  }
  if (!isNode(root) || root.kind !== 'module') {
    throw new CliStructuredError(
      'COMPOSE.ENTRY_EXPORT_INVALID',
      `Entry module "${resolvedPath}" must default-export the app's root.`,
      {
        fix: 'Build it with appRoot() from @prisma/composer.',
        where: { path: resolvedPath },
      },
    );
  }

  return { from: 'entry', path: resolvedPath, files: [...new Set([resolvedPath, ...files])], root };
}

/** Imports `configFile` natively and returns its `deploy` section (or `composer`, the former name), `undefined` when it has none, with the app files the import loaded. */
export async function importSection(
  configFile: string,
  recorded?: Set<string>,
): Promise<{ readonly section: unknown; readonly files: readonly string[] }> {
  const { mod, files } = await importRecorded(
    configFile,
    {
      code: 'COMPOSE.CONFIG_UNLOADABLE',
      what: 'config',
      fix: "A config that holds the app is imported with the runtime's own loader, as an entry module is. Make it load under Node's type stripping or Bun.",
    },
    recorded,
  );
  const read = readSection(defaultExport(mod), configFile);
  if (!read.ok) {
    const { finding } = read;
    throw new CliStructuredError(finding.code, finding.summary, {
      ...(finding.why === undefined ? {} : { why: finding.why }),
      fix: finding.fix,
      where: { path: configFile },
    });
  }
  return { section: read.section, files: [...new Set([configFile, ...files])] };
}

/** The app root a `deploy` section from a native import of `configFile` holds as `app`. */
export function sectionAppRoot(section: unknown, configFile: string): AppRootNode {
  if (section === undefined) {
    throw new CliStructuredError('COMPOSE.CONFIG_EXPORT_INVALID', noSectionMessage(configFile), {
      why: "The app is read from a native import of the file, and that import's default export has no `deploy` property, though the Prisma CLI's own load of the file had one.",
      fix: "Export the section from the file itself, as `export default definePrismaConfig({ deploy: ... })`, with nothing that only the Prisma CLI's loader understands.",
      where: { path: configFile },
    });
  }
  const app =
    typeof section === 'object' && section !== null && 'app' in section ? section.app : undefined;
  if (isAppRoot(app)) return app;
  throw new CliStructuredError(
    'COMPOSE.CONFIG_EXPORT_INVALID',
    `The \`app\` field of the \`deploy\` section in "${configFile}" must be the app's root.`,
    {
      fix: "Set `app: appRoot('name', ({ provision }) => { ... })`, with appRoot imported from @prisma/composer.",
      where: { path: configFile },
    },
  );
}

/** Reads the app root from the `app` field of the `deploy` section in a native import of `configFile`. */
export async function loadSectionApp(
  configFile: string,
  recorded?: Set<string>,
): Promise<LoadedApp> {
  const { section, files } = await importSection(configFile, recorded);
  return { from: 'section', path: configFile, files, root: sectionAppRoot(section, configFile) };
}
