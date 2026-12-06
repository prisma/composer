import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assemble, type CommandsBuildAdapter, runMigration, serve } from '../commands-build.ts';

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

  test('refuses a build with no install command, so the Compute SDK never chooses one', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-commands-build-cwd-');
    const { install: _, ...withoutInstall } = commandsBuild({});

    for (const build of [withoutInstall, commandsBuild({ install: ' ' })]) {
      await expect(
        assemble({ configDirectory, build, address: 'shop.api', cwd }, module),
      ).rejects.toThrow(/non-empty install, build and start commands/);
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
    expect(server.cwd).toBe(path.join(configDirectory, 'api'));
    expect(server.argv({ port: 4000, host: '127.0.0.1' })).toEqual([
      'sh',
      '-c',
      'node dist/server.js',
    ]);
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

describe("run a database's migrate command", () => {
  const connection = {
    DATABASE_URL: 'postgres://user:direct-secret@db.example/app',
    DATABASE_URL_POOLED: 'postgres://user:pooled-secret@pool.example/app',
  };

  test('runs in its folder with the shell environment and the connection strings over it', async () => {
    const { configDirectory } = makeApp();
    process.env['MIGRATION_TEST_SHELL'] = 'from-shell';
    process.env['DATABASE_URL'] = 'postgres://shell/ignored';
    try {
      await runMigration({
        address: 'shop.database',
        command:
          'printf "%s\\n%s\\n%s\\n" "$MIGRATION_TEST_SHELL" "$DATABASE_URL" "$DATABASE_URL_POOLED" > seen.txt',
        dir: 'api',
        configDirectory,
        connection,
      });
    } finally {
      delete process.env['MIGRATION_TEST_SHELL'];
      delete process.env['DATABASE_URL'];
    }

    expect(fs.readFileSync(path.join(configDirectory, 'api', 'seen.txt'), 'utf8')).toBe(
      `from-shell\n${connection.DATABASE_URL}\n${connection.DATABASE_URL_POOLED}\n`,
    );
  });

  test('a failing command fails with its output, the connection strings hidden, naming the database', async () => {
    const { configDirectory } = makeApp();

    const failure = runMigration({
      address: 'shop.database',
      command: 'echo "cannot reach $DATABASE_URL or $DATABASE_URL_POOLED" >&2; exit 4',
      dir: '.',
      configDirectory,
      connection,
    });

    await expect(failure).rejects.toThrow(
      /migration command of the database "shop\.database" failed[\s\S]*exited with code 4[\s\S]*cannot reach <hidden> or <hidden>/,
    );
    await expect(failure).rejects.not.toThrow(/secret/);
  });
});
