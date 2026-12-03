import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { checkHost } from './check-cli-engine-pin-host.mjs';

const ENGINE = '@prisma/cli-engine';
const TOOLCHAIN = '@prisma/orm-toolchain';
const CLI = '@prisma/composer-cli';
const WORKSPACE_DEPENDENCIES = [CLI, '@prisma/composer', '@prisma/composer-prisma-cloud'];

let root;

function write(relativePath, content) {
  const full = join(root, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function writePackage(dir, manifest) {
  write(join(dir, 'package.json'), JSON.stringify(manifest));
}

function workspaceDir(name) {
  return join('workspace', name.replace('@prisma/', ''));
}

function writeWorkspacePackage(name, manifest = {}) {
  writePackage(workspaceDir(name), { name, ...manifest });
  mkdirSync(join(root, 'node_modules/@prisma'), { recursive: true });
  symlinkSync(join(root, workspaceDir(name)), join(root, 'node_modules', name));
}

function writeHost(dependencies) {
  writePackage('node_modules/prisma', {
    name: 'prisma',
    version: '8.0.0',
    dependencies: Object.fromEntries(dependencies.map((name) => [name, '0.0.1'])),
  });
}

/** The healthy hoisted layout: the host, the shared registry packages and the workspace links all at the root. */
function healthyTree() {
  writeHost([...WORKSPACE_DEPENDENCIES, ENGINE, TOOLCHAIN, 'execa']);
  writePackage(`node_modules/${ENGINE}`, { name: ENGINE });
  writePackage(`node_modules/${TOOLCHAIN}`, { name: TOOLCHAIN });
  writeWorkspacePackage(CLI, {
    exports: { './family': './dist/family.mjs' },
    peerDependencies: { [ENGINE]: '0.0.1' },
  });
  write(join(workspaceDir(CLI), 'dist/family.mjs'), 'export {};\n');
  writeWorkspacePackage('@prisma/composer');
  writeWorkspacePackage('@prisma/composer-prisma-cloud', {
    dependencies: { [TOOLCHAIN]: '0.0.1' },
  });
}

function run() {
  return checkHost({
    hostManifestPath: join(root, 'node_modules/prisma/package.json'),
    workspacePackages: WORKSPACE_DEPENDENCIES.map((name) => ({
      name,
      dir: join(root, workspaceDir(name)),
    })),
  });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-engine-pin-host-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('checkHost', () => {
  it('passes when every workspace dependency of the host is the workspace package and every shared package is one copy', () => {
    healthyTree();

    assert.deepEqual(run(), []);
  });

  for (const name of WORKSPACE_DEPENDENCIES) {
    it(`fails when the host resolves a registry copy of ${name} nested beside it`, () => {
      healthyTree();
      writePackage(join('node_modules/prisma/node_modules', name), { name });

      const [failure, ...rest] = run();

      assert.equal(rest.length, 0);
      assert.match(failure, new RegExp(`resolves ${name} to .*node_modules/prisma/node_modules`));
      assert.match(failure, new RegExp(`pnpm override of ${name}`));
    });

    it(`fails when ${name} cannot be found from the host`, () => {
      healthyTree();
      unlinkSync(join(root, 'node_modules', name));

      const [failure, ...rest] = run();

      assert.equal(rest.length, 0);
      assert.match(failure, new RegExp(`cannot find ${name}\\.`));
      assert.match(failure, new RegExp(`its ${name} devDependency`));
    });
  }

  it('fails for a workspace package the host newly depends on that has no override', () => {
    healthyTree();
    writeHost([...WORKSPACE_DEPENDENCIES, ENGINE, TOOLCHAIN, '@prisma/composer-new-target']);
    writePackage('workspace/composer-new-target', { name: '@prisma/composer-new-target' });
    writePackage('node_modules/prisma/node_modules/@prisma/composer-new-target', {
      name: '@prisma/composer-new-target',
    });

    const failures = checkHost({
      hostManifestPath: join(root, 'node_modules/prisma/package.json'),
      workspacePackages: [...WORKSPACE_DEPENDENCIES, '@prisma/composer-new-target'].map((name) => ({
        name,
        dir: join(root, workspaceDir(name)),
      })),
    });

    assert.equal(failures.length, 1);
    assert.match(
      failures[0],
      /resolves @prisma\/composer-new-target to .*node_modules\/prisma\/node_modules/,
    );
  });

  it('says to build the family first when the workspace package has no dist', () => {
    healthyTree();
    rmSync(join(root, workspaceDir(CLI), 'dist'), { recursive: true });

    assert.deepEqual(run(), [
      `${join(root, workspaceDir(CLI), 'dist/family.mjs')} does not exist: build ${CLI} first (pnpm turbo run build --filter=${CLI}).`,
    ]);
  });

  it('fails when the host and the family load different copies of the engine', () => {
    healthyTree();
    writePackage(`node_modules/prisma/node_modules/${ENGINE}`, { name: ENGINE });

    const [failure, ...rest] = run();

    assert.equal(rest.length, 0);
    assert.match(
      failure,
      /loads @prisma\/cli-engine from .*, but workspace packages load different copies: @prisma\/composer-cli at /,
    );
    assert.match(failure, /root pnpm override of @prisma\/cli-engine/);
  });

  it('fails when a shared package the host depends on is not installed', () => {
    healthyTree();
    rmSync(join(root, 'node_modules', ENGINE), { recursive: true, force: true });

    assert.deepEqual(run(), [
      'the installed prisma cannot find @prisma/cli-engine; run pnpm install.',
    ]);
  });

  it('fails when the host and a workspace package load different copies of an ORM package', () => {
    healthyTree();
    writePackage(`node_modules/prisma/node_modules/${TOOLCHAIN}`, { name: TOOLCHAIN });

    const [failure, ...rest] = run();

    assert.equal(rest.length, 0);
    assert.match(
      failure,
      /loads @prisma\/orm-toolchain from .*, but workspace packages load different copies: @prisma\/composer-prisma-cloud at /,
    );
  });

  it('ignores a workspace package that names a shared package only as a peer and has no copy of it', () => {
    healthyTree();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'peer-only-')));
    writeFileSync(
      join(outside, 'package.json'),
      JSON.stringify({ name: '@prisma/peer-only', peerDependencies: { [TOOLCHAIN]: '0.0.1' } }),
    );

    const failures = checkHost({
      hostManifestPath: join(root, 'node_modules/prisma/package.json'),
      workspacePackages: [
        ...WORKSPACE_DEPENDENCIES.map((name) => ({ name, dir: join(root, workspaceDir(name)) })),
        { name: '@prisma/peer-only', dir: outside },
      ],
    });
    rmSync(outside, { recursive: true, force: true });

    assert.deepEqual(failures, []);
  });

  it('reports every failure together', () => {
    healthyTree();
    writePackage('node_modules/prisma/node_modules/@prisma/composer', { name: '@prisma/composer' });
    unlinkSync(join(root, 'node_modules/@prisma/composer-prisma-cloud'));
    writePackage(`node_modules/prisma/node_modules/${ENGINE}`, { name: ENGINE });

    const failures = run();

    assert.equal(failures.length, 3);
    assert.match(failures.join('\n'), /resolves @prisma\/composer to /);
    assert.match(failures.join('\n'), /cannot find @prisma\/composer-prisma-cloud\./);
    assert.match(failures.join('\n'), /loads @prisma\/cli-engine from /);
  });
});
