import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { CliStructuredError } from '@internal/foundation/errors';
import { loadEntry, loadSectionApp } from '../load-entry.ts';

const fixture = (name: string) => path.join(import.meta.dir, 'fixtures', name);

describe('loadEntry()', () => {
  test('accepts an app root default export', async () => {
    const entry = await loadEntry(fixture('valid-root.ts'), import.meta.dir);
    expect(entry.root.kind).toBe('module');
    expect(entry.root.isRoot()).toBe(true);
    expect(entry.path).toBe(fixture('valid-root.ts'));
  });

  test('accepts a module() default export', async () => {
    const entry = await loadEntry(fixture('module-root.ts'), import.meta.dir);
    expect(entry.root.kind).toBe('module');
    expect(entry.root.isRoot()).toBe(false);
  });

  test('a service default export is COMPOSE.ROOT_NOT_MODULE, naming appRoot()', async () => {
    const error: unknown = await loadEntry(fixture('valid-service.ts'), import.meta.dir).catch(
      (e: unknown) => e,
    );

    expect(CliStructuredError.is(error)).toBe(true);
    if (!CliStructuredError.is(error)) throw new Error('unreachable');
    expect(error.code).toBe('COMPOSE.ROOT_NOT_MODULE');
    expect(error.message).toBe(
      `The entry "${fixture('valid-service.ts')}" default-exports a service. The app's root must be a module, built with appRoot().`,
    );
    expect(error.fix).toBe(
      "Provision the service inside a root, e.g. export default appRoot('name', ({ provision }) => { provision(service); }).",
    );
    expect(error.where?.path).toBe(fixture('valid-service.ts'));
  });

  test('rejects a plain-object default export — names what the module must export', async () => {
    const error: unknown = await loadEntry(fixture('non-node-export.ts'), import.meta.dir).catch(
      (e: unknown) => e,
    );

    expect(CliStructuredError.is(error)).toBe(true);
    if (!CliStructuredError.is(error)) throw new Error('unreachable');
    expect(error.code).toBe('COMPOSE.ENTRY_EXPORT_INVALID');
    expect(error.message).toBe(
      `Entry module "${fixture('non-node-export.ts')}" must default-export the app's root.`,
    );
    expect(error.fix).toBe('Build it with appRoot() from @prisma/composer.');
  });

  test('rejects a resource default export — a resource is not a valid root', async () => {
    await expect(loadEntry(fixture('resource-export.ts'), import.meta.dir)).rejects.toThrow(
      /must default-export the app's root/,
    );
  });

  test('resolves the entry path against the given cwd', async () => {
    const entry = await loadEntry('fixtures/valid-root.ts', import.meta.dir);
    expect(entry.path).toBe(fixture('valid-root.ts'));
  });

  test('a non-JSX import failure is COMPOSE.ENTRY_UNLOADABLE carrying the entry path and the cause', async () => {
    const error: unknown = await loadEntry(fixture('does-not-exist.ts'), import.meta.dir).catch(
      (e: unknown) => e,
    );

    expect(CliStructuredError.is(error)).toBe(true);
    if (!CliStructuredError.is(error)) throw new Error('unreachable');
    expect(error.code).toBe('COMPOSE.ENTRY_UNLOADABLE');
    expect(error.message).toContain(
      `Failed to import entry module "${fixture('does-not-exist.ts')}"`,
    );
    expect(error.where?.path).toBe(fixture('does-not-exist.ts'));
    expect(error.cause).toBeDefined();
  });

  // Bun's own module loader transforms JSX — this failure is node-specific
  // (the CLI's shebang runtime; see node-compat.test.ts), so it's reproduced
  // by spawning real node against a small standalone driver rather than
  // calling loadEntry() in-process here.
  test('a .tsx transitively imported by the entry gets a tailored error under node', () => {
    const result = spawnSync('node', [fixture('run-load-entry.ts'), fixture('jsx-in-graph.ts')], {
      encoding: 'utf8',
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(fixture('jsx-in-graph.tsx'));
    expect(result.stderr).toContain("node's own module loader");
    expect(result.stderr).toContain('JSX transform');
    expect(result.stderr).toContain('examples/email/scripts/build.ts');
    // where.path carries the entry (ruling on `where`: the natural path).
    expect(result.stderr).toContain(`Where: ${fixture('jsx-in-graph.ts')}`);
  }, 15000);

  // The resolve hook is node-specific (Bun resolves .js→.ts natively).
  // These tests spawn real node so the hook registration path is exercised.

  test('a .js-extension import resolves to the .ts source under node', () => {
    const result = spawnSync(
      'node',
      [fixture('run-load-entry.ts'), fixture('entry-js-ext-import.ts')],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
  }, 15000);

  test('an extensionless import resolves to the .ts source under node', () => {
    const result = spawnSync(
      'node',
      [fixture('run-load-entry.ts'), fixture('entry-no-ext-import.ts')],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
  }, 15000);

  test('a .mjs-extension import resolves to the .mts source under node', () => {
    const result = spawnSync(
      'node',
      [fixture('run-load-entry.ts'), fixture('entry-mjs-ext-import.ts')],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
  }, 15000);

  test('a .cjs-extension import resolves to the .cts source under node', () => {
    const result = spawnSync(
      'node',
      [fixture('run-load-entry.ts'), fixture('entry-cjs-ext-import.ts')],
      { encoding: 'utf8' },
    );

    // The hook resolved .cjs → .cts; resolution succeeded, but the fixture's
    // export is not a Composer node, so the failure is ENTRY_EXPORT_INVALID.
    expect(result.stderr).not.toContain('Cannot find module');
    expect(result.stderr).toContain("must default-export the app's root");
  }, 15000);

  test('a genuinely missing relative import still fails with the original error under node', () => {
    const result = spawnSync(
      'node',
      [fixture('run-load-entry.ts'), fixture('entry-truly-missing-import.ts')],
      { encoding: 'utf8' },
    );

    expect(result.status).not.toBe(0);
    // The hook exhausted all candidates; the original ERR_MODULE_NOT_FOUND is re-thrown.
    expect(result.stderr).toContain('truly-missing');
  }, 15000);

  // Bun resolves .js→.ts natively — load in-process to confirm the hook is a
  // no-op (nothing is registered) and the imports still work.
  test('a .js-extension import loads correctly in-process under bun', async () => {
    const entry = await loadEntry(fixture('entry-js-ext-import.ts'), import.meta.dir);
    expect(entry.root.name).toBe('fixture-js-ext-root');
  });

  test('an extensionless import loads correctly in-process under bun', async () => {
    const entry = await loadEntry(fixture('entry-no-ext-import.ts'), import.meta.dir);
    expect(entry.root.name).toBe('fixture-no-ext-root');
  });
});

describe('loadSectionApp()', () => {
  test("reads the root from the `deploy` section's `app` in a native import of the config, with the app files it loaded", async () => {
    const configFile = fixture(path.join('section-app', 'prisma.config.ts'));

    const loaded = await loadSectionApp(configFile);

    expect(loaded.from).toBe('section');
    expect(loaded.path).toBe(configFile);
    expect(loaded.root.name).toBe('section-app');
    expect(loaded.root.isRoot()).toBe(true);
    expect([...loaded.files].sort()).toEqual(
      [configFile, fixture(path.join('section-app', 'module.ts'))].sort(),
    );
  });

  test('a section whose `app` is not an app root is COMPOSE.CONFIG_EXPORT_INVALID, naming the config', async () => {
    const configFile = fixture(path.join('section-not-root', 'prisma.config.ts'));

    const error: unknown = await loadSectionApp(configFile).catch((e: unknown) => e);

    expect(CliStructuredError.is(error)).toBe(true);
    if (!CliStructuredError.is(error)) throw new Error('unreachable');
    expect(error.code).toBe('COMPOSE.CONFIG_EXPORT_INVALID');
    expect(error.message).toBe(
      `The \`app\` field of the \`deploy\` section in "${configFile}" must be the app's root.`,
    );
    expect(error.where?.path).toBe(configFile);
  });

  test('a config whose native import has no `deploy` section is COMPOSE.CONFIG_EXPORT_INVALID, saying so', async () => {
    const configFile = fixture(path.join('section-missing', 'prisma.config.ts'));

    const error: unknown = await loadSectionApp(configFile).catch((e: unknown) => e);

    expect(CliStructuredError.is(error)).toBe(true);
    if (!CliStructuredError.is(error)) throw new Error('unreachable');
    expect(error.code).toBe('COMPOSE.CONFIG_EXPORT_INVALID');
    expect(error.message).toBe(
      `${configFile} declares no \`deploy\` section. Pass the prisma.config.ts that declares it.`,
    );
    expect(error.where?.path).toBe(configFile);
  });

  test('reads the root from a section under its former name, `composer`', async () => {
    const configFile = fixture(path.join('section-app-former', 'prisma.config.ts'));

    const loaded = await loadSectionApp(configFile);

    expect(loaded.from).toBe('section');
    expect(loaded.root.name).toBe('section-app-former');
  });

  test('a config that sets both `deploy` and `composer` is CONFIG.SECTION_TWICE, naming both', async () => {
    const configFile = fixture(path.join('section-twice', 'prisma.config.ts'));

    const error: unknown = await loadSectionApp(configFile).catch((e: unknown) => e);

    expect(CliStructuredError.is(error)).toBe(true);
    if (!CliStructuredError.is(error)) throw new Error('unreachable');
    expect(error.code).toBe('CONFIG.SECTION_TWICE');
    expect(error.message).toBe(
      `${configFile} sets both \`deploy\` and \`composer\`, so it declares Composer's section twice.`,
    );
    expect(error.where?.path).toBe(configFile);
  });
});
