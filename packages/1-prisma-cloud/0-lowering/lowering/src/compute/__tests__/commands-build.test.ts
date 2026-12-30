import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assemble, type CommandsBuildAdapter, serve } from '../commands-build.ts';

const tmpDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeApp(): { configDirectory: string; module: string } {
  const configDirectory = makeDir('prisma-composer-service-build-');
  const serviceDir = path.join(configDirectory, 'api');
  fs.mkdirSync(serviceDir);
  fs.writeFileSync(
    path.join(serviceDir, 'package.json'),
    JSON.stringify({ name: 'api', private: true }),
  );
  fs.writeFileSync(path.join(serviceDir, 'server.js'), 'console.log("api");\n');
  fs.writeFileSync(path.join(configDirectory, 'wrapper.mjs'), 'export default { run() {} };\n');
  return {
    configDirectory,
    module: pathToFileURL(path.join(configDirectory, 'wrapper.mjs')).href,
  };
}

function commandsBuild(commands: Partial<CommandsBuildAdapter>): CommandsBuildAdapter {
  return {
    extension: '@prisma/composer-prisma-cloud',
    type: 'commands',
    dir: 'api',
    install: 'true',
    build: 'mkdir -p out && echo built > out/marker.txt',
    start: 'node server.js',
    ...commands,
  };
}

function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

describe('assemble a Service built by its own commands', () => {
  test('runs the install and build commands as written and launches the start command as written', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');

    const bundle = await assemble(
      {
        configDirectory,
        build: commandsBuild({ install: 'echo installed > installed.txt', port: 4321 }),
        address: 'shop.api',
        cwd,
      },
      module,
    );

    const serviceDir = path.join(configDirectory, 'api');
    expect(fs.readFileSync(path.join(serviceDir, 'installed.txt'), 'utf8')).toBe('installed\n');
    expect(fs.readFileSync(path.join(serviceDir, 'out', 'marker.txt'), 'utf8')).toBe('built\n');
    const files = filesUnder(path.join(bundle.dir, 'bundle'));
    expect(files).toContain(path.join('out', 'marker.txt'));
    expect(files).toContain('server.js');
    expect(bundle.entry).toBe('bundle/.prisma/launcher.mjs');
    expect(fs.existsSync(path.join(bundle.dir, 'main.mjs'))).toBe(true);
    const plan: unknown = JSON.parse(
      fs.readFileSync(path.join(bundle.dir, 'bundle', '.prisma', 'plan.json'), 'utf8'),
    );
    expect(plan).toMatchObject({ port: 4321 });
    expect(JSON.stringify(plan)).toContain('node server.js');
  });

  test('warns when the whole Service folder ships because the server cannot be traced', async () => {
    const { configDirectory, module } = makeApp();
    const warnings: string[] = [];

    await assemble(
      {
        configDirectory,
        build: commandsBuild({ start: './run.sh' }),
        address: 'shop.api',
        cwd: makeDir('prisma-composer-commands-build-cwd-'),
        warn: (text) => warnings.push(text),
      },
      module,
    );

    expect(warnings).toEqual([
      expect.stringContaining('The build output is the whole Service folder'),
    ]);
  });

  test('ships the server and the packages it loads, not the whole node_modules', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');
    const serviceDir = path.join(configDirectory, 'api');
    for (const name of ['used', 'unused']) {
      const packageDir = path.join(serviceDir, 'node_modules', name);
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name }));
      fs.writeFileSync(path.join(packageDir, 'index.js'), `module.exports = '${name}';\n`);
    }
    fs.writeFileSync(path.join(serviceDir, 'server.js'), 'console.log(require("used"));\n');

    const bundle = await assemble(
      { configDirectory, build: commandsBuild({}), address: 'shop.api', cwd },
      module,
    );

    const files = filesUnder(path.join(bundle.dir, 'bundle'));
    expect(files).toContain('server.js');
    expect(files).toContain(path.join('node_modules', 'used', 'index.js'));
    expect(files.some((file) => file.startsWith(path.join('node_modules', 'unused')))).toBe(false);
  });

  test('a failing build command stops the deploy with its output and names the Service', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');

    await expect(
      assemble(
        {
          configDirectory,
          build: commandsBuild({ build: 'echo broken-build >&2 && exit 3' }),
          address: 'shop.api',
          cwd,
        },
        module,
      ),
    ).rejects.toThrow(/"shop\.api"[\s\S]*did not build \(build_failed\)[\s\S]*broken-build/);
  });

  test('warns about a package.json that cannot be read also when the build fails', async () => {
    const { configDirectory, module } = makeApp();
    fs.writeFileSync(path.join(configDirectory, 'api', 'package.json'), '{ "name": ');
    const warnings: string[] = [];

    await expect(
      assemble(
        {
          configDirectory,
          build: commandsBuild({ build: 'exit 3' }),
          address: 'shop.api',
          cwd: makeDir('prisma-composer-commands-build-cwd-'),
          warn: (text) => warnings.push(text),
        },
        module,
      ),
    ).rejects.toThrow('did not build (build_failed)');

    expect(warnings).toEqual(['package.json cannot be read as a JSON object.']);
  });

  test('refuses a build with no install command, so the Compute SDK never chooses one', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');
    const { install: _, ...withoutInstall } = commandsBuild({});

    for (const build of [withoutInstall, commandsBuild({ install: ' ' })]) {
      await expect(
        assemble({ configDirectory, build, address: 'shop.api', cwd }, module),
      ).rejects.toThrow(/a non-empty or null install command/);
    }
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  test('runs no install step when install is null and the Service has no dependencies', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');

    const bundle = await assemble(
      { configDirectory, build: commandsBuild({ install: null }), address: 'shop.api', cwd },
      module,
    );

    expect(filesUnder(path.join(bundle.dir, 'bundle'))).toContain('server.js');
  });

  test('refuses install: null for a Service with dependencies, so the Compute SDK never chooses an install', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');
    fs.writeFileSync(
      path.join(configDirectory, 'api', 'package.json'),
      JSON.stringify({ name: 'api', private: true, dependencies: { hono: '^4.0.0' } }),
    );

    await expect(
      assemble(
        { configDirectory, build: commandsBuild({ install: null }), address: 'shop.api', cwd },
        module,
      ),
    ).rejects.toThrow(/"shop\.api" sets `install: null`[\s\S]*such as `npm install`/);
    expect(fs.existsSync(path.join(configDirectory, 'api', 'out'))).toBe(false);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  test('serves the static folder the build wrote, with the Compute SDK launcher', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');
    const { start: _, ...build } = commandsBuild({
      build: 'mkdir -p site && echo "<h1>shop</h1>" > site/index.html',
      static: 'site',
    });

    const bundle = await assemble({ configDirectory, build, address: 'shop.web', cwd }, module);

    expect(filesUnder(path.join(bundle.dir, 'bundle'))).toEqual([
      path.join('.prisma', 'launcher.mjs'),
      path.join('.prisma', 'plan.json'),
      'index.html',
    ]);
    expect(bundle.entry).toBe('bundle/.prisma/launcher.mjs');
    const plan: unknown = JSON.parse(
      fs.readFileSync(path.join(bundle.dir, 'bundle', '.prisma', 'plan.json'), 'utf8'),
    );
    expect(plan).toEqual({ kind: 'static', dir: '.', port: null });
  });

  test('runs no build step when build is null', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');

    const bundle = await assemble(
      { configDirectory, build: commandsBuild({ build: null }), address: 'shop.api', cwd },
      module,
    );

    expect(fs.existsSync(path.join(configDirectory, 'api', 'out'))).toBe(false);
    expect(filesUnder(path.join(bundle.dir, 'bundle'))).toContain('server.js');
  });

  test('refuses a build with both a start command and a static folder, or neither', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');
    const { start: _, ...neither } = commandsBuild({});

    for (const build of [
      commandsBuild({ static: 'site' }),
      neither,
      commandsBuild({ start: '', static: 'site' }),
      commandsBuild({ start: 'node server.js', static: '' }),
    ]) {
      await expect(
        assemble({ configDirectory, build, address: 'shop.api', cwd }, module),
      ).rejects.toThrow(/either a non-empty start command or a static folder/);
    }
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  test('a Service folder that holds the deploy directory, reached through a symbolic link, is not copied into itself', async () => {
    const { configDirectory, module } = makeApp();
    const linkParent = makeDir('prisma-composer-commands-build-link-');
    const linkedConfigDirectory = path.join(linkParent, 'app');
    fs.symlinkSync(configDirectory, linkedConfigDirectory);

    const bundle = await assemble(
      {
        configDirectory: linkedConfigDirectory,
        build: commandsBuild({
          dir: '.',
          build: 'echo built > marker.txt',
          start: 'node api/server.js',
        }),
        address: 'shop.api',
        cwd: linkedConfigDirectory,
      },
      module,
    );

    const files = filesUnder(path.join(bundle.dir, 'bundle'));
    expect(files).toContain('marker.txt');
    expect(files.some((file) => file.startsWith('.prisma-composer'))).toBe(false);
  });

  test("an earlier deploy's staging folder anywhere in the Service folder is not copied", async () => {
    const { configDirectory, module } = makeApp();
    const serviceDir = path.join(configDirectory, 'api');
    for (const staged of ['.prisma-composer', path.join('lib', '.prisma-composer')]) {
      fs.mkdirSync(path.join(serviceDir, staged, 'builds'), { recursive: true });
      fs.writeFileSync(path.join(serviceDir, staged, 'builds', 'old.txt'), 'old\n');
    }

    const bundle = await assemble(
      { configDirectory, build: commandsBuild({}), address: 'shop.api', cwd: configDirectory },
      module,
    );

    const files = filesUnder(path.join(bundle.dir, 'bundle'));
    expect(files).toContain('server.js');
    expect(files.some((file) => file.includes('.prisma-composer'))).toBe(false);
  });
});

describe('serve a Service under prisma dev', () => {
  test('runs the build command in the Service folder, then serves the start command as written', async () => {
    const { configDirectory } = makeApp();
    const server = await serve({
      configDirectory,
      build: commandsBuild({ start: 'node dist/server.js' }),
      address: 'shop.api',
    });

    expect(fs.readFileSync(path.join(configDirectory, 'api', 'out', 'marker.txt'), 'utf8')).toBe(
      'built\n',
    );
    expect(server?.cwd).toBe(path.join(configDirectory, 'api'));
    expect(server?.argv({ port: 4000, host: '127.0.0.1' })).toEqual([
      'sh',
      '-c',
      'node dist/server.js',
    ]);
  });

  test('runs no build step when build is null', async () => {
    const { configDirectory } = makeApp();
    const server = await serve({
      configDirectory,
      build: commandsBuild({ build: null }),
      address: 'shop.api',
    });

    expect(fs.existsSync(path.join(configDirectory, 'api', 'out'))).toBe(false);
    expect(server?.argv({ port: 4000, host: '127.0.0.1' })).toEqual(['sh', '-c', 'node server.js']);
  });

  test('builds and serves a Service whose install is null', async () => {
    const { configDirectory } = makeApp();
    const server = await serve({
      configDirectory,
      build: commandsBuild({ install: null }),
      address: 'shop.api',
    });

    expect(fs.existsSync(path.join(configDirectory, 'api', 'out', 'marker.txt'))).toBe(true);
    expect(server?.argv({ port: 4000, host: '127.0.0.1' })).toEqual(['sh', '-c', 'node server.js']);
  });

  test('a static site has no dev server, so prisma dev assembles it as a deploy does', async () => {
    const { configDirectory } = makeApp();
    const { start: _, ...build } = commandsBuild({ static: 'site' });

    expect(await serve({ configDirectory, build, address: 'shop.web' })).toBeUndefined();
    expect(fs.existsSync(path.join(configDirectory, 'api', 'out'))).toBe(false);
  });

  test('a failing build command fails serve with its output and names the Service', async () => {
    const { configDirectory } = makeApp();

    await expect(
      serve({
        configDirectory,
        build: commandsBuild({ build: 'echo broken-dev-build >&2 && exit 4' }),
        address: 'shop.api',
      }),
    ).rejects.toThrow(/"shop\.api" did not build[\s\S]*exited with code 4[\s\S]*broken-dev-build/);
  });
});
