import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import nextjs from '@internal/nextjs';
import { assemble as assembleNextjs } from '@internal/nextjs/control';
import node from '@internal/node';
import { assemble as assembleNode } from '@internal/node/control';
import { packageComputeArtifact, readComputeInputDocument } from '../compute/artifact.ts';

function makeBundle(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

/** Un-gzips and inspects the deterministic tar subset, without a tar library. */
function readTar(gz: Buffer): {
  names: string[];
  read: (name: string) => string;
  link: (name: string) => string | undefined;
  mode: (name: string) => number | undefined;
} {
  const tar = zlib.gunzipSync(gz);
  const names: string[] = [];
  const contents = new Map<string, string>();
  const links = new Map<string, string>();
  const modes = new Map<string, number>();
  let nextPax: Record<string, string> = {};
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive block
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const headerName = rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName;
    const size = Number.parseInt(
      header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim(),
      8,
    );
    const mode = Number.parseInt(
      header.subarray(100, 108).toString('utf8').replace(/\0.*$/s, '').trim(),
      8,
    );
    const typeflag = header.subarray(156, 157).toString('utf8');
    const linkname = header.subarray(157, 257).toString('utf8').replace(/\0.*$/s, '');
    offset += 512;
    const content = tar.subarray(offset, offset + size);
    if (typeflag === 'x') {
      let paxOffset = 0;
      while (paxOffset < content.length) {
        const separator = content.indexOf(0x20, paxOffset);
        const length = Number.parseInt(
          content.subarray(paxOffset, separator).toString('ascii'),
          10,
        );
        const record = content.subarray(separator + 1, paxOffset + length - 1).toString('utf8');
        const equals = record.indexOf('=');
        nextPax[record.slice(0, equals)] = record.slice(equals + 1);
        paxOffset += length;
      }
      offset += Math.ceil(size / 512) * 512;
      continue;
    }
    const name = nextPax['path'] ?? headerName;
    contents.set(name, content.toString('utf8'));
    modes.set(name, mode);
    if (typeflag === '2') links.set(name, nextPax['linkpath'] ?? linkname);
    names.push(name);
    nextPax = {};
    offset += Math.ceil(size / 512) * 512;
  }
  return {
    names,
    read: (name: string) => contents.get(name) ?? '',
    link: (name: string) => links.get(name),
    mode: (name: string) => modes.get(name),
  };
}

describe('packageComputeArtifact', () => {
  test('prints a constant bootstrap that reads data before dynamically importing the wrapper and app', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default { run: async () => {} };' });

    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const { read } = readTar(fs.readFileSync(artifact.path));
    const bootstrap = read('bootstrap.js');

    const importLines = bootstrap.split('\n').filter((line) => /^\s*import\b/.test(line));
    expect(importLines).toEqual(['import { readFile } from "node:fs/promises";']);
    expect(bootstrap).toContain('for (const constructor of [URL, URLSearchParams])');
    expect(bootstrap).toContain('Object.defineProperty(this, inspect');
    expect(bootstrap).toContain('const main = (await import(boot.moduleEntrypoint)).default;');
    expect(bootstrap).toContain(
      'await main.run(boot.address, () => import(boot.appEntrypoint), boot.inputDocument);',
    );
    expect(JSON.parse(read('compute.bootstrap.json'))).toEqual({
      moduleEntrypoint: './main.js',
      appEntrypoint: './server.js',
      address: 'auth',
    });
  });

  test('writes the input document into the bootstrap data as nested JSON', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });

    const artifact = packageComputeArtifact({
      id: 'web',
      bundleDir,
      appEntry: 'server.js',
      address: 'shop.web',
      inputDocument: { siteName: 'Shop', greeting: { $platform: { name: 'WEB_GREETING' } } },
    });
    const { read } = readTar(fs.readFileSync(artifact.path));

    expect(JSON.parse(read('compute.bootstrap.json')).inputDocument).toEqual({
      siteName: 'Shop',
      greeting: { $platform: { name: 'WEB_GREETING' } },
    });
  });

  test('packing the same input document twice yields identical bytes', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });
    const pack = () =>
      packageComputeArtifact({
        id: 'web',
        bundleDir,
        appEntry: 'server.js',
        address: 'shop.web',
        inputDocument: { siteName: 'Shop' },
      });

    const first = pack();
    const second = pack();

    expect(first.path).toBe(second.path);
    expect(first.sha256).toBe(second.sha256);
  });

  test('a changed input document yields a different path', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });
    const pack = (siteName: string) =>
      packageComputeArtifact({
        id: 'web',
        bundleDir,
        appEntry: 'server.js',
        address: 'shop.web',
        inputDocument: { siteName },
      });

    expect(pack('Shop').path).not.toBe(pack('Shop and more').path);
  });

  test('executes the generated data-backed bootstrap under Bun', () => {
    const bundleDir = makeBundle({
      'main.js':
        'export default { run: async (address, boot, inputDocument) => { await boot(); console.log(`address:${address}`); console.log(`input:${JSON.stringify(inputDocument)}`); } };',
      'server.js': 'console.log("server:booted");',
    });
    const artifact = packageComputeArtifact({
      id: 'executable',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
      inputDocument: { greeting: 'hi' },
    });
    const archive = readTar(fs.readFileSync(artifact.path));
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-bootstrap-run-'));
    for (const name of ['bootstrap.js', 'compute.bootstrap.json', 'main.js', 'server.js']) {
      fs.writeFileSync(path.join(runtimeDir, name), archive.read(name));
    }

    const child = Bun.spawnSync({ cmd: [process.execPath, 'bootstrap.js'], cwd: runtimeDir });
    const stdout = new TextDecoder().decode(child.stdout);
    const stderr = new TextDecoder().decode(child.stderr);

    expect(child.exitCode, stderr).toBe(0);
    expect(stdout).toContain('server:booted');
    expect(stdout).toContain('address:auth');
    expect(stdout).toContain('input:{"greeting":"hi"}');
  });

  test('keeps caller-provided entry, address and input document strings out of executable JavaScript', () => {
    const marker = 'globalThis.COMPROMISED = true';
    const bundleEntry = `main\`; ${marker}; \`.js`;
    const appEntry = `server\`; ${marker}; \`.js`;
    const address = `auth\`); ${marker}; (\``;
    const hostile = `"\`); ${marker}; (\`"`;
    const inputDocument = { [hostile]: hostile };
    const bundleDir = makeBundle({
      [bundleEntry]: 'export default {};',
      [appEntry]: 'export default {};',
    });

    const artifact = packageComputeArtifact({
      id: 'hostile-data',
      bundleDir,
      bundleEntry,
      appEntry,
      address,
      inputDocument,
    });
    const { read } = readTar(fs.readFileSync(artifact.path));

    expect(read('bootstrap.js')).not.toContain(marker);
    expect(JSON.parse(read('compute.bootstrap.json'))).toEqual({
      moduleEntrypoint: `./${bundleEntry}`,
      appEntrypoint: `./${appEntry}`,
      address,
      inputDocument,
    });
  });

  test('writes compute.manifest.json with entrypoint bootstrap.js and the packaged address', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });

    const artifact = packageComputeArtifact({
      id: 'hello',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const { read } = readTar(fs.readFileSync(artifact.path));

    expect(JSON.parse(read('compute.manifest.json'))).toEqual({
      manifestVersion: '1',
      entrypoint: 'bootstrap.js',
      address: 'auth',
    });
  });

  test('records listens: false in the manifest for a service that does not listen on its port', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });

    const artifact = packageComputeArtifact({
      id: 'scheduler',
      bundleDir,
      appEntry: 'server.js',
      address: 'cron.scheduler',
      listens: false,
    });
    const { read } = readTar(fs.readFileSync(artifact.path));

    expect(JSON.parse(read('compute.manifest.json'))).toEqual({
      manifestVersion: '1',
      entrypoint: 'bootstrap.js',
      address: 'cron.scheduler',
      listens: false,
    });
  });

  test('auto-detects main.mjs when main.js is absent', () => {
    const bundleDir = makeBundle({ 'main.mjs': 'export default {};' });

    const artifact = packageComputeArtifact({
      id: 'storefront',
      bundleDir,
      appEntry: 'server.js',
      address: 'storefront',
    });
    const { read } = readTar(fs.readFileSync(artifact.path));

    expect(JSON.parse(read('compute.bootstrap.json')).moduleEntrypoint).toBe('./main.mjs');
  });

  test('packaging twice with identical inputs yields an identical sha256 AND an identical path (redeploy noops)', () => {
    const bundleDir = makeBundle({
      'main.js': 'export default { run: async () => {} };',
      'nested/asset.txt': 'hello',
    });

    const first = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const second = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });

    expect(first.sha256).toBe(second.sha256);
    // The path is a Deployment prop: it must be stable for identical content,
    // or every redeploy registers as an update instead of a noop.
    expect(first.path).toBe(second.path);
    expect(fs.readFileSync(first.path).equals(fs.readFileSync(second.path))).toBe(true);
  });

  test('different content yields a different path (a new build must register as an update)', () => {
    const a = packageComputeArtifact({
      id: 'auth',
      bundleDir: makeBundle({ 'main.js': 'export default {}; // v1' }),
      appEntry: 'server.js',
      address: 'auth',
    });
    const b = packageComputeArtifact({
      id: 'auth',
      bundleDir: makeBundle({ 'main.js': 'export default {}; // v2' }),
      appEntry: 'server.js',
      address: 'auth',
    });

    expect(a.sha256).not.toBe(b.sha256);
    expect(a.path).not.toBe(b.path);
  });

  test('the output path is namespaced per OS user, never the bare shared prisma-composer-compute dir', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });

    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });

    // A fixed os.tmpdir()/prisma-composer-compute dir is owned by whichever OS user
    // creates it first; every other user's writes then fail EACCES.
    const sharedDir = path.join(os.tmpdir(), 'prisma-composer-compute');
    expect(artifact.path.startsWith(`${sharedDir}${path.sep}`)).toBe(false);
    expect(artifact.path).toContain(`prisma-composer-compute-${String(os.userInfo().uid)}`);
  });

  test('a different address changes the hash (the bootstrap data is address-specific)', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });

    const a = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const b = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'storefront',
    });

    expect(a.sha256).not.toBe(b.sha256);
  });

  test('a different appEntry changes the hash (the bootstrap data names the boot import)', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });

    const a = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const b = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'other-server.js',
      address: 'auth',
    });

    expect(a.sha256).not.toBe(b.sha256);
  });

  test('packages every bundle file, sorted, alongside the bootstrap and manifest', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};', 'b.txt': 'b', 'a.txt': 'a' });

    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const { names } = readTar(fs.readFileSync(artifact.path));

    expect(names).toEqual([
      'a.txt',
      'b.txt',
      'bootstrap.js',
      'bunfig.toml',
      'compute.bootstrap.json',
      'compute.manifest.json',
      'main.js',
    ]);
  });

  test('injects bunfig.toml disabling bun auto-install into every artifact', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });
    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const { read } = readTar(fs.readFileSync(artifact.path));
    expect(read('bunfig.toml')).toContain('auto = "disable"');
  });

  test('preserves a framework-produced symlink whose target stays inside the bundle', () => {
    const bundleDir = makeBundle({
      'main.js': 'export default {};',
      'node_modules/real/index.js': '// real',
    });
    // A bun/Next-standalone-shaped relative directory symlink.
    fs.symlinkSync('real', path.join(bundleDir, 'node_modules', 'link'));

    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const archive = readTar(fs.readFileSync(artifact.path));

    expect(archive.names).toContain('node_modules/link');
    expect(archive.link('node_modules/link')).toBe('real');
  });

  test('rewrites an absolute in-bundle symlink to a deploy-relative target', () => {
    const bundleDir = makeBundle({
      'main.js': 'export default {};',
      'node_modules/real/index.js': '// real',
    });
    fs.symlinkSync(
      path.join(bundleDir, 'node_modules', 'real'),
      path.join(bundleDir, 'node_modules', 'link'),
    );

    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const archive = readTar(fs.readFileSync(artifact.path));

    expect(archive.link('node_modules/link')).toBe('real');
    expect(archive.link('node_modules/link')).not.toContain(bundleDir);
  });

  test('preserves executable mode for staged runtime files', () => {
    const bundleDir = makeBundle({
      'main.js': 'export default {};',
      'node_modules/tool/bin/run': '#!/bin/sh\nexit 0\n',
    });
    const executable = path.join(bundleDir, 'node_modules', 'tool', 'bin', 'run');
    fs.chmodSync(executable, 0o755);
    const sourceMode = (fs.statSync(executable).mode & 0o100) !== 0 ? 0o755 : 0o644;

    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const archive = readTar(fs.readFileSync(artifact.path));

    expect(archive.mode('node_modules/tool/bin/run')).toBe(sourceMode);
    expect(archive.mode('main.js')).toBe(0o644);
  });

  test('uses a PAX linkpath for a safe framework symlink target longer than USTAR allows', () => {
    const longTarget = `.pnpm/${'next-with-peer-context-'.repeat(5)}/node_modules/next`;
    const bundleDir = makeBundle({
      'main.js': 'export default {};',
      [`node_modules/${longTarget}/index.js`]: '// real',
    });
    fs.symlinkSync(longTarget, path.join(bundleDir, 'node_modules', 'next'));

    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir,
      appEntry: 'server.js',
      address: 'auth',
    });
    const archive = readTar(fs.readFileSync(artifact.path));

    expect(Buffer.byteLength(longTarget, 'utf8')).toBeGreaterThan(100);
    expect(archive.link('node_modules/next')).toBe(longTarget);
  });

  test('uses a PAX path for a bundle file whose path cannot fit USTAR fields', () => {
    const longPath = `assets/${'a'.repeat(140)}/${'b'.repeat(120)}/asset.txt`;
    const bundleDir = makeBundle({
      'main.js': 'export default {};',
      [longPath]: 'long-path asset',
    });

    const artifact = packageComputeArtifact({
      id: 'long-path',
      bundleDir,
      appEntry: 'server.js',
      address: 'long-path',
    });
    const archive = readTar(fs.readFileSync(artifact.path));

    expect(Buffer.byteLength(longPath, 'utf8')).toBeGreaterThan(255);
    expect(archive.read(longPath)).toBe('long-path asset');
  });

  test('rejects a symlink whose real target escapes the assembled bundle', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-symlink-escape-'));
    const bundleDir = path.join(parent, 'bundle');
    fs.mkdirSync(bundleDir);
    fs.writeFileSync(path.join(bundleDir, 'main.js'), 'export default {};');
    fs.writeFileSync(path.join(parent, 'secret.txt'), 'must not ship');
    fs.symlinkSync('../secret.txt', path.join(bundleDir, 'escaped'));

    expect(() =>
      packageComputeArtifact({ id: 'auth', bundleDir, appEntry: 'server.js', address: 'auth' }),
    ).toThrow(/symlink at escaped escapes the bundle root/);
  });

  test('rejects a link whose literal target leaves the bundle and re-enters through an outside alias', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-symlink-alias-'));
    const bundleDir = path.join(parent, 'bundle');
    fs.mkdirSync(path.join(bundleDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(bundleDir, 'main.js'), 'export default {};');
    fs.writeFileSync(path.join(bundleDir, 'node_modules', 'pkg', 'index.js'), '// real');
    // An alias OUTSIDE the bundle pointing back at it: the link below resolves
    // (realpath) inside the bundle, but the literal target archived into the tar
    // walks out through the alias — which every extractor rejects.
    fs.symlinkSync(bundleDir, path.join(parent, 'alias'));
    fs.symlinkSync(
      path.join('..', '..', 'alias', 'node_modules', 'pkg'),
      path.join(bundleDir, 'node_modules', 'aliased'),
    );

    expect(() =>
      packageComputeArtifact({ id: 'auth', bundleDir, appEntry: 'server.js', address: 'auth' }),
    ).toThrow(/symlink at node_modules\/aliased has a target that leaves the bundle/);
  });

  test('rejects a dangling symlink instead of emitting an unusable artifact', () => {
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });
    fs.symlinkSync('missing.js', path.join(bundleDir, 'dangling'));

    expect(() =>
      packageComputeArtifact({ id: 'auth', bundleDir, appEntry: 'server.js', address: 'auth' }),
    ).toThrow(/symlink at dangling is dangling/);
  });

  test('rejects a FIFO before attempting to read it', () => {
    if (process.platform === 'win32') return;
    const bundleDir = makeBundle({ 'main.js': 'export default {};' });
    const fifo = path.join(bundleDir, 'runtime.pipe');
    const created = Bun.spawnSync({ cmd: ['mkfifo', fifo] });
    expect(created.exitCode).toBe(0);

    expect(() =>
      packageComputeArtifact({ id: 'auth', bundleDir, appEntry: 'server.js', address: 'auth' }),
    ).toThrow(/unsupported filesystem entry: runtime\.pipe/);
  });

  test('a missing bundle dir (destroy before any build) returns a placeholder instead of throwing', () => {
    const artifact = packageComputeArtifact({
      id: 'auth',
      bundleDir: path.join(os.tmpdir(), 'prisma-composer-artifact-test-does-not-exist'),
      appEntry: 'server.js',
      address: 'auth',
    });

    expect(artifact).toEqual({ path: '', sha256: 'absent' });
  });
});

describe('readComputeInputDocument', () => {
  const unpacked = (bootData: string | undefined): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-boot-data-'));
    if (bootData !== undefined)
      fs.writeFileSync(path.join(dir, 'compute.bootstrap.json'), bootData);
    return dir;
  };

  test('returns the input document a packaged artifact carries', () => {
    const artifact = packageComputeArtifact({
      id: 'web',
      bundleDir: makeBundle({ 'main.js': 'export default {};' }),
      appEntry: 'server.js',
      address: 'shop.web',
      inputDocument: { siteName: 'Shop' },
    });
    const { read } = readTar(fs.readFileSync(artifact.path));

    expect(readComputeInputDocument(unpacked(read('compute.bootstrap.json')))).toEqual({
      siteName: 'Shop',
    });
  });

  test('returns nothing for a service that declares no input', () => {
    expect(readComputeInputDocument(unpacked('{"address":"shop.web"}'))).toBeUndefined();
  });

  test('fails for a missing boot file', () => {
    expect(() => readComputeInputDocument(unpacked(undefined))).toThrow(/the file is missing/);
  });

  test('fails for a boot file that cannot be read, naming the error code', () => {
    const dir = unpacked(undefined);
    fs.mkdirSync(path.join(dir, 'compute.bootstrap.json'));

    expect(() => readComputeInputDocument(dir)).toThrow(/the file could not be read \(EISDIR\)/);
  });

  test('fails for a boot file that is not JSON', () => {
    expect(() => readComputeInputDocument(unpacked('{not json'))).toThrow(/it is not JSON/);
  });

  test('fails for a boot file that is not a JSON object', () => {
    for (const bootData of ['[]', 'null']) {
      expect(() => readComputeInputDocument(unpacked(bootData))).toThrow(/it is not a JSON object/);
    }
  });
});

describe('an app whose build output holds env files', () => {
  const ENV_FILES = ['.env', '.env.production', 'nested/.env', 'node_modules/db/.env'];

  const appWithOutputIn = (output: string): string =>
    makeBundle({
      'service.ts': 'export default {};',
      '.next/required-server-files.json': JSON.stringify({ relativeAppDir: '' }),
      ...Object.fromEntries(
        ['server.js', 'node_modules/db/index.js', ...ENV_FILES].map((file) => [
          `${output}/${file}`,
          'STRIPE_KEY=fake',
        ]),
      ),
    });

  const pack = async (kind: 'node' | 'nextjs', app: string) => {
    const module = pathToFileURL(path.join(app, 'service.ts')).href;
    const input = { address: 'shop.web', cwd: app, configDirectory: app };
    const bundle =
      kind === 'node'
        ? await assembleNode({
            ...input,
            build: node({ module, dir: 'dist', entry: 'server.js' }),
          })
        : await assembleNextjs({ ...input, build: nextjs({ module, appDir: '.' }) });
    return packageComputeArtifact({
      id: 'web',
      bundleDir: bundle.dir,
      appEntry: bundle.entry,
      address: 'shop.web',
    });
  };

  test.each([
    ['node', 'dist'],
    ['nextjs', '.next/standalone'],
  ] as const)(
    'built with %s() is packaged as if it held none',
    async (kind, output) => {
      const app = appWithOutputIn(output);
      const artifact = await pack(kind, app);
      const { names } = readTar(fs.readFileSync(artifact.path));

      expect(names).toContain('bundle/server.js');
      expect(names).toContain('bundle/node_modules/db/index.js');
      expect(names.filter((name) => path.posix.basename(name).startsWith('.env'))).toEqual([]);

      for (const file of ENV_FILES) fs.rmSync(path.join(app, output, file));
      expect((await pack(kind, app)).sha256).toBe(artifact.sha256);
    },
    20_000,
  );
});
