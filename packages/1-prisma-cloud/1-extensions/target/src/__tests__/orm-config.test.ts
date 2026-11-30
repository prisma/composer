/**
 * `resolveOrmConfig` — the config-path → project-facts resolution the
 * lowering does when assembling `OrmMigration` props. Loads real
 * `prisma.config.ts` fixtures via PN's config loader: the widget
 * fixture (no packs) and the packed fixture (one synthetic pack). No
 * database / Prisma Cloud involved.
 */
import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import {
  fileUrlHrefFromAbsolutePath,
  loadContractJson,
  resolveMigrationsDir,
  resolveOrmConfig,
} from '../orm-config.ts';
import { GADGET_PACK_HEAD_HASH, GADGET_PACK_ID } from './fixtures/packed-contract/pack.ts';
import widgetContractJson from './fixtures/widget-contract/emitted/contract.json' with {
  type: 'json',
};

const widgetConfig = path.join(
  import.meta.dir,
  'fixtures',
  'widget-contract',
  'source',
  'prisma.config.ts',
);

const packedConfig = path.join(
  import.meta.dir,
  'fixtures',
  'packed-contract',
  'source',
  'prisma.config.ts',
);

describe('resolveOrmConfig', () => {
  test('resolves the default migrations/ dir relative to the config file', async () => {
    const project = await resolveOrmConfig(widgetConfig);
    // The widget config sets no `migrations.dir`, so PN's default `migrations/`
    // resolves next to the config file (its `source/` directory).
    expect(path.normalize(project.migrationsDir)).toBe(
      path.join(path.dirname(widgetConfig), 'migrations'),
    );
    expect(path.isAbsolute(project.migrationsDir)).toBe(true);
  });

  test('a config with no extension packs yields []', async () => {
    const project = await resolveOrmConfig(widgetConfig);
    expect(project.extensionPacks).toEqual([]);
  });

  test('resolves the emitted contract artifact path from the config output', async () => {
    const project = await resolveOrmConfig(widgetConfig);
    expect(path.normalize(project.contractArtifactPath)).toBe(
      path.join(path.dirname(widgetConfig), '..', 'emitted', 'contract.json'),
    );
    expect(path.isAbsolute(project.contractArtifactPath)).toBe(true);
  });

  test('without explicit output, the emitted contract path defaults next to the contract source', async () => {
    const project = await resolveOrmConfig(packedConfig);
    expect(path.normalize(project.contractArtifactPath)).toBe(
      path.join(path.dirname(packedConfig), 'contract.json'),
    );
  });

  test('loadContractJson reads the emitted contract the config identifies', async () => {
    const project = await resolveOrmConfig(widgetConfig);
    expect(await loadContractJson(project.contractArtifactPath)).toEqual(widgetContractJson);
  });

  test('fileUrlHrefFromAbsolutePath turns Windows drive paths into file:// URLs', () => {
    expect(fileUrlHrefFromAbsolutePath(String.raw`C:\Users\x\contract.json`)).toBe(
      'file:///C:/Users/x/contract.json',
    );
    expect(fileUrlHrefFromAbsolutePath(String.raw`C:\Users\My Name\contract.json`)).toBe(
      'file:///C:/Users/My%20Name/contract.json',
    );
    expect(fileUrlHrefFromAbsolutePath('/tmp/contract.json')).toBe('file:///tmp/contract.json');
  });

  test('fileUrlHrefFromAbsolutePath percent-encodes # and ? in path segments', () => {
    expect(fileUrlHrefFromAbsolutePath(String.raw`C:\Users\a#b\contract.json`)).toBe(
      'file:///C:/Users/a%23b/contract.json',
    );
    expect(fileUrlHrefFromAbsolutePath(String.raw`C:\Users\a?b\contract.json`)).toBe(
      'file:///C:/Users/a%3Fb/contract.json',
    );
    expect(fileUrlHrefFromAbsolutePath('/tmp/a#b/contract.json')).toBe(
      'file:///tmp/a%23b/contract.json',
    );
    expect(fileUrlHrefFromAbsolutePath('/tmp/a?b/contract.json')).toBe(
      'file:///tmp/a%3Fb/contract.json',
    );
  });

  test('surfaces declared extension packs with their contract-space heads', async () => {
    const project = await resolveOrmConfig(packedConfig);
    expect(project.extensionPacks.map((p) => p.id)).toEqual([GADGET_PACK_ID]);
    expect(project.extensionPacks[0]?.contractSpace?.headRef.hash).toBe(GADGET_PACK_HEAD_HASH);
  });

  test('resolveMigrationsDir stays the migrationsDir projection of resolveOrmConfig', async () => {
    expect(await resolveMigrationsDir(widgetConfig)).toBe(
      (await resolveOrmConfig(widgetConfig)).migrationsDir,
    );
  });
});
