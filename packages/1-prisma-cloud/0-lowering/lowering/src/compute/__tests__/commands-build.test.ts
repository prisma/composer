import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assemble, type ServiceBuildAdapter, serve } from '../service-build.ts';

const tmpDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** An app folder holding prisma.config.ts's directory, a Service folder `api/`, and the boot wrapper module. */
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

function serviceBuild(module: string, commands: Partial<ServiceBuildAdapter>): ServiceBuildAdapter {
  return {
    extension: '@prisma/composer-prisma-cloud',
    type: 'service',
    module,
    entry: '.prisma/launcher.mjs',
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
  test('runs the build command as written and launches the start command as written', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-service-build-cwd-');
    const reports: Readonly<Record<string, string | number>>[] = [];

    const bundle = await assemble({
      configDirectory,
      build: serviceBuild(module, {}),
      address: 'shop.api',
      cwd,
      report: (data) => reports.push(data),
    });

    expect(fs.readFileSync(path.join(configDirectory, 'api', 'out', 'marker.txt'), 'utf8')).toBe(
      'built\n',
    );
    const files = filesUnder(path.join(bundle.dir, 'bundle'));
    expect(files).toContain(path.join('out', 'marker.txt'));
    expect(files).toContain('server.js');
    expect(bundle.entry).toBe('bundle/.prisma/launcher.mjs');
    expect(fs.existsSync(path.join(bundle.dir, 'main.mjs'))).toBe(true);
    const plan = fs.readFileSync(path.join(bundle.dir, 'bundle', '.prisma', 'plan.json'), 'utf8');
    expect(plan).toContain('node server.js');
    expect(reports[0]).toHaveProperty('output');
  });

  test('a failing build command stops the deploy with its output', async () => {
    const { configDirectory, module } = makeApp();
    const cwd = makeDir('prisma-composer-service-build-cwd-');

    await expect(
      assemble({
        configDirectory,
        build: serviceBuild(module, { build: 'echo broken-build >&2 && exit 3' }),
        address: 'shop.api',
        cwd,
      }),
    ).rejects.toThrow(/did not build \(build_failed\)[\s\S]*broken-build/);
  });
});

describe('serve a Service under prisma dev', () => {
  test('runs the build command, then the start command, each as written, in the Service folder', async () => {
    const { configDirectory, module } = makeApp();
    const server = await serve({
      configDirectory,
      build: serviceBuild(module, { build: 'npm run build', start: 'node dist/server.js' }),
      address: 'shop.api',
    });

    expect(server.cwd).toBe(path.join(configDirectory, 'api'));
    expect(server.argv({ port: 4000, host: '127.0.0.1' })).toEqual([
      'sh',
      '-c',
      'sh -c "$0" && exec sh -c "$1"',
      'npm run build',
      'node dist/server.js',
    ]);
  });
});
