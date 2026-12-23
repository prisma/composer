import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assemble, standaloneServerPath } from '../exports/control.ts';
import nextjs from '../exports/index.ts';

const tmpDirs: string[] = [];

/** A fresh tmp root standing in for a Next app: src/service.ts, .next/standalone/<deep>, .next/static, public. */
function makeAppRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-nextjs-assemble-'));
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  return root;
}

function moduleUrl(root: string): string {
  return pathToFileURL(path.join(root, 'src', 'service.ts')).href;
}

/**
 * Same file/dir even when Windows reports the path as 8.3 (`RUNNER~1`) on one
 * side and the long form (`runneradmin`) on the other — common when comparing
 * `os.tmpdir()` paths to junction/`realpath` results.
 */
function isSamePath(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.ino !== 0 && sb.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino) {
      return true;
    }
  } catch {
    // fall through to native realpath
  }
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/**
 * Writes a `next build` standalone tree with the app nested at `apps/web` (the
 * monorepo shape — `outputFileTracingRoot` above the app), plus the client assets
 * Next omits (`.next/static`, `public/` at the app root, NOT in standalone) and
 * the `required-server-files.json` manifest Next writes recording where it put
 * the app (`relativeAppDir`). Returns the deep app-relative path.
 */
function writeNextBuild(root: string): { appRel: string } {
  const standalone = path.join(root, '.next', 'standalone');
  const appOut = path.join(standalone, 'apps', 'web');
  fs.mkdirSync(appOut, { recursive: true });
  fs.writeFileSync(path.join(appOut, 'server.js'), '// standalone server\n');
  fs.mkdirSync(path.join(standalone, 'node_modules', 'next'), { recursive: true });
  fs.writeFileSync(path.join(standalone, 'node_modules', 'next', 'marker.txt'), 'next\n');
  fs.symlinkSync('next', path.join(standalone, 'node_modules', 'next-linked'), 'dir');
  // Client assets — omitted from standalone by Next, at the app root.
  fs.mkdirSync(path.join(root, '.next', 'static'), { recursive: true });
  fs.writeFileSync(path.join(root, '.next', 'static', 'chunk.js'), '// static asset\n');
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'favicon.ico'), 'icon\n');
  // Next's manifest — records the app's subpath within standalone (posix).
  fs.writeFileSync(
    path.join(root, '.next', 'required-server-files.json'),
    JSON.stringify({
      relativeAppDir: 'apps/web',
      config: { outputFileTracingRoot: root },
    }),
  );
  fs.writeFileSync(
    path.join(root, 'src', 'service.ts'),
    'export default { hello: "wrap" as const };\n',
  );
  return { appRel: path.join('apps', 'web') };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('assemble()', () => {
  test('rejects a non-nextjs build adapter', async () => {
    const root = makeAppRoot();
    await expect(
      assemble({
        configDirectory: '/',
        address: 'web',
        cwd: root,
        build: {
          extension: '@prisma/composer/node',
          type: 'node',
          module: moduleUrl(root),
          entry: 'server.js',
        },
      }),
    ).rejects.toThrow(/expected a "nextjs" build adapter/);
  });

  test('rejects when there is no standalone build — says run next build', async () => {
    const root = makeAppRoot();
    await expect(
      assemble({
        configDirectory: '/',
        address: 'web',
        cwd: root,
        build: nextjs({ module: moduleUrl(root), appDir: '..' }),
      }),
    ).rejects.toThrow(/no .*standalone under .* run `next build`/);
  });

  test('ships the standalone tree, copies static/public to the located app dir, main.mjs at root', async () => {
    const root = makeAppRoot();
    const { appRel } = writeNextBuild(root);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-nextjs-cwd-'));
    tmpDirs.push(cwd);

    const result = await assemble({
      configDirectory: '/',
      address: 'storefront.web',
      cwd,
      build: nextjs({ module: moduleUrl(root), appDir: '..' }),
    });

    const workDir = path.join(cwd, '.prisma-composer', 'artifacts', 'storefront.web');
    const bundleApp = path.join(workDir, 'bundle', appRel);
    expect(result.dir).toBe(workDir);
    // The deep server path came from Next's manifest (relativeAppDir), prefixed with bundle/.
    expect(result.entry).toBe('bundle/apps/web/server.js');
    expect(fs.existsSync(path.join(workDir, 'main.mjs'))).toBe(true);
    // Standalone tree shipped (incl. the hoisted node_modules at its root).
    expect(fs.existsSync(path.join(bundleApp, 'server.js'))).toBe(true);
    expect(fs.existsSync(path.join(workDir, 'bundle', 'node_modules', 'next', 'marker.txt'))).toBe(
      true,
    );
    const nextLinked = path.join(workDir, 'bundle', 'node_modules', 'next-linked');
    expect(fs.lstatSync(nextLinked).isSymbolicLink()).toBe(true);
    // Windows junctions store an absolute target; unix keeps the relative one.
    expect(path.resolve(path.dirname(nextLinked), fs.readlinkSync(nextLinked))).toBe(
      path.resolve(workDir, 'bundle', 'node_modules', 'next'),
    );
    if (process.platform !== 'win32') {
      expect(fs.readlinkSync(nextLinked)).toBe('next');
    }
    // The documented copy: static + public placed beside the app's server.js.
    expect(fs.existsSync(path.join(bundleApp, '.next', 'static', 'chunk.js'))).toBe(true);
    expect(fs.existsSync(path.join(bundleApp, 'public', 'favicon.ico'))).toBe(true);
    // We never wrote into the user's build output.
    expect(fs.existsSync(path.join(root, '.next', 'standalone', 'main.mjs'))).toBe(false);
    // Bundle.watch names the standalone output dir (ADR-0041).
    expect(result.watch).toEqual([path.join(root, '.next', 'standalone')]);
    expect(Object.keys(result).sort()).toEqual(['dir', 'entry', 'watch']);
  }, 20_000);

  test('leaves out every env file, keeps the build output as it is, and names the variables the server would have read', async () => {
    const root = makeAppRoot();
    const { appRel } = writeNextBuild(root);
    const standalone = path.join(root, '.next', 'standalone');
    const planted = 'never-described-91c2';
    const envFiles = {
      [path.join(standalone, appRel, '.env')]:
        `STRIPE_KEY=${planted}\nNEXT_PUBLIC_SITE=${planted}\nNODE_ENV=${planted}\nEMPTY=`,
      [path.join(standalone, appRel, '.env.production')]: `MAIL_KEY=${planted}`,
      [path.join(standalone, '.env')]: `ROOT_ONLY=${planted}`,
      [path.join(standalone, 'node_modules', 'next', '.env')]: `PACKAGE_ONLY=${planted}`,
      [path.join(root, 'public', '.env.example')]: `EXAMPLE=${planted}`,
    };
    for (const [file, text] of Object.entries(envFiles)) fs.writeFileSync(file, text);

    const result = await assemble({
      configDirectory: '/',
      address: 'storefront.web',
      cwd: root,
      build: nextjs({ module: moduleUrl(root), appDir: '..' }),
    });

    const names = fs
      .readdirSync(result.dir, { recursive: true, withFileTypes: true })
      .map((entry) => entry.name);
    expect(names).toContain('server.js');
    expect(names.filter((name) => name.startsWith('.env'))).toEqual([]);
    for (const [file, text] of Object.entries(envFiles)) {
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
    }
    expect(result.leftOutVariables).toEqual([
      { name: 'MAIL_KEY', file: '.env.production' },
      { name: 'STRIPE_KEY', file: '.env' },
    ]);
    expect(JSON.stringify(result)).not.toContain(planted);
  }, 20_000);

  test('does not stage the missing target of a symlink named .env', async () => {
    const root = makeAppRoot();
    const { appRel } = writeNextBuild(root);
    fs.mkdirSync(path.join(root, 'config'));
    fs.writeFileSync(path.join(root, 'config', 'secrets'), 'STRIPE_KEY=fake');
    fs.symlinkSync(
      path.join('..', '..', 'config', 'secrets'),
      path.join(root, '.next', 'standalone', appRel, '.env'),
      'file',
    );

    const result = await assemble({
      configDirectory: '/',
      address: 'storefront.web',
      cwd: root,
      build: nextjs({ module: moduleUrl(root), appDir: '..' }),
    });

    expect(fs.existsSync(path.join(result.dir, 'bundle', 'config'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'config', 'secrets'))).toBe(true);
  }, 20_000);

  test('standaloneServerPath locates the app server.js (the integration-test seam)', () => {
    const root = makeAppRoot();
    writeNextBuild(root);
    const server = standaloneServerPath(nextjs({ module: moduleUrl(root), appDir: '..' }));
    expect(server).toBe(path.join(root, '.next', 'standalone', 'apps', 'web', 'server.js'));
  });

  test('stages a pnpm virtual-store target that Next omitted behind a traced link', async () => {
    const root = makeAppRoot();
    writeNextBuild(root);
    const standalone = path.join(root, '.next', 'standalone');
    const source = path.join(
      root,
      'node_modules',
      '.pnpm',
      'semver@6.3.1',
      'node_modules',
      'semver',
    );
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'index.js'), 'module.exports = "6.3.1";\n');
    const linkDir = path.join(standalone, 'node_modules', '.pnpm', 'node_modules');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync('../semver@6.3.1/node_modules/semver', path.join(linkDir, 'semver'), 'dir');

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-nextjs-cwd-'));
    tmpDirs.push(cwd);
    const result = await assemble({
      configDirectory: '/',
      address: 'storefront.web',
      cwd,
      build: nextjs({ module: moduleUrl(root), appDir: '..' }),
    });

    const bundleStore = path.join(
      cwd,
      '.prisma-composer',
      'artifacts',
      'storefront.web',
      'bundle',
      'node_modules',
      '.pnpm',
    );
    const semverLink = path.join(bundleStore, 'node_modules', 'semver');
    const semverTarget = path.join(bundleStore, 'semver@6.3.1', 'node_modules', 'semver');
    expect(fs.lstatSync(semverLink).isSymbolicLink()).toBe(true);
    // Windows junctions store an absolute target; unix keeps the relative one.
    expect(path.resolve(path.dirname(semverLink), fs.readlinkSync(semverLink))).toBe(
      path.resolve(semverTarget),
    );
    if (process.platform !== 'win32') {
      expect(fs.readlinkSync(semverLink).split(path.sep).join('/')).toBe(
        '../semver@6.3.1/node_modules/semver',
      );
    }
    expect(fs.readFileSync(path.join(semverTarget, 'index.js'), 'utf8')).toContain('6.3.1');
    expect((result.watch ?? []).some((p) => isSamePath(p, source))).toBe(true);
  }, 20_000);

  test('stages and remaps an absolute link that points into the tracing root outside standalone', async () => {
    // pnpm on Windows: junctions under .next/standalone often store an absolute
    // target into the app's node_modules/.pnpm store (outside standalone). The
    // first remap pass cannot rewrite those; assemble must stage + repoint.
    const root = makeAppRoot();
    writeNextBuild(root);
    const standalone = path.join(root, '.next', 'standalone');
    const source = path.join(
      root,
      'node_modules',
      '.pnpm',
      'semver@6.3.1',
      'node_modules',
      'semver',
    );
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'index.js'), 'module.exports = "6.3.1";\n');
    const linkDir = path.join(standalone, 'node_modules');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(source, path.join(linkDir, 'semver'), 'dir');

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-nextjs-cwd-'));
    tmpDirs.push(cwd);
    const result = await assemble({
      configDirectory: '/',
      address: 'storefront.web',
      cwd,
      build: nextjs({ module: moduleUrl(root), appDir: '..' }),
    });

    const semverLink = path.join(result.dir, 'bundle', 'node_modules', 'semver');
    const semverTarget = path.join(
      result.dir,
      'bundle',
      'node_modules',
      '.pnpm',
      'semver@6.3.1',
      'node_modules',
      'semver',
    );
    expect(fs.lstatSync(semverLink).isSymbolicLink()).toBe(true);
    expect(path.resolve(path.dirname(semverLink), fs.readlinkSync(semverLink))).toBe(
      path.resolve(semverTarget),
    );
    expect(fs.readFileSync(path.join(semverLink, 'index.js'), 'utf8')).toContain('6.3.1');
    expect((result.watch ?? []).some((p) => isSamePath(p, source))).toBe(true);
  }, 20_000);

  test('refuses a manifest whose app location escapes its tracing root', async () => {
    const root = makeAppRoot();
    writeNextBuild(root);
    const manifestPath = path.join(root, '.next', 'required-server-files.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ relativeAppDir: '../evil', config: {} }));

    await expect(
      assemble({
        configDirectory: '/',
        address: 'storefront.web',
        cwd: root,
        build: nextjs({ module: moduleUrl(root), appDir: '..' }),
      }),
    ).rejects.toThrow(/escapes its tracing root/);
  }, 20_000);

  test('names the missing manifest field when links need repair and no tracing root is recorded', async () => {
    const root = makeAppRoot();
    writeNextBuild(root);
    const standalone = path.join(root, '.next', 'standalone');
    const linkDir = path.join(standalone, 'node_modules', '.pnpm', 'node_modules');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync('../semver@6.3.1/node_modules/semver', path.join(linkDir, 'semver'), 'dir');
    const manifestPath = path.join(root, '.next', 'required-server-files.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ relativeAppDir: 'apps/web', config: {} }));

    await expect(
      assemble({
        configDirectory: '/',
        address: 'storefront.web',
        cwd: root,
        build: nextjs({ module: moduleUrl(root), appDir: '..' }),
      }),
    ).rejects.toThrow(/records no config\.outputFileTracingRoot/);
  }, 20_000);

  test('fails at assemble when a staged store payload carries an escaping link', async () => {
    const root = makeAppRoot();
    writeNextBuild(root);
    const standalone = path.join(root, '.next', 'standalone');
    const source = path.join(
      root,
      'node_modules',
      '.pnpm',
      'semver@6.3.1',
      'node_modules',
      'semver',
    );
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'index.js'), 'module.exports = "6.3.1";\n');
    fs.writeFileSync(path.join(root, 'outside-the-bundle.txt'), 'must not ship');
    // Copied verbatim into the bundle by staging, where it points outside.
    fs.symlinkSync(
      path.join(root, 'outside-the-bundle.txt'),
      path.join(source, 'escaped.txt'),
      'file',
    );
    const linkDir = path.join(standalone, 'node_modules', '.pnpm', 'node_modules');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync('../semver@6.3.1/node_modules/semver', path.join(linkDir, 'semver'), 'dir');

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-composer-nextjs-cwd-'));
    tmpDirs.push(cwd);

    await expect(
      assemble({
        configDirectory: '/',
        address: 'storefront.web',
        cwd,
        build: nextjs({ module: moduleUrl(root), appDir: '..' }),
      }),
    ).rejects.toThrow(/assembled bundle contains a symlink whose target escapes the bundle/);
  }, 20_000);

  test('assembles a complete standalone build when its recorded tracing root is absent', async () => {
    const root = makeAppRoot();
    writeNextBuild(root);
    const manifestPath = path.join(root, '.next', 'required-server-files.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.config.outputFileTracingRoot = path.join(root, 'missing-build-machine-root');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const result = await assemble({
      configDirectory: '/',
      address: 'storefront.web',
      cwd: root,
      build: nextjs({ module: moduleUrl(root), appDir: '..' }),
    });

    expect(fs.existsSync(path.join(result.dir, result.entry))).toBe(true);
  }, 20_000);
});
