/**
 * Assembles a Prisma Compute artifact: the app-built bundle plus the
 * extension-printed bootstrap and manifest, tarred and gzipped deterministically
 * (fixed mtimes, sorted entry order) so an unchanged service noops on
 * redeploy — a rebuild is the only thing that changes the hash. Lives here
 * (not in @prisma/composer-prisma-cloud/control) because it needs node:fs/node:zlib,
 * which the extension's shipped src may never import (invariant 5).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { isWithin } from '@internal/bundle-paths';

/** The content type every Composer compute artifact is uploaded with (a deterministic tar.gz). */
export const ARTIFACT_CONTENT_TYPE = 'application/gzip';

export interface PackageComputeArtifactOptions {
  /** The service's provision id — namespaces the temp output path. */
  readonly id: string;
  /** The assembled bundle directory (wrapper + app entry + fixups). */
  readonly bundleDir: string;
  /** The Prisma App wrapper file inside bundleDir. Defaults to main.js|main.mjs. */
  readonly bundleEntry?: string;
  /**
   * The app's own runnable inside bundleDir (e.g. "server.js") — recorded in
   * the bootstrap data consumed by the generated bootstrap.
   */
  readonly appEntry: string;
  /** The node's deployment address — recorded as intrinsic artifact metadata. */
  readonly address: string;
  /** `false` for a service that does not listen on its port — recorded in the manifest only then, so other artifacts are unchanged. */
  readonly listens?: boolean;
  /** The service's input document as a JSON value, written into the bootstrap data as nested JSON and passed to `run()` at boot. Left out for a service that declares no input. */
  readonly inputDocument?: unknown;
}

export interface ComputeArtifact {
  readonly path: string;
  readonly sha256: string;
}

const MANIFEST_VERSION = '1';

/** Finds main.js/main.mjs in a bundle dir when no explicit entry is given. */
function resolveEntry(bundleDir: string, entry: string | undefined): string {
  if (entry !== undefined) return entry;
  const found = fs.readdirSync(bundleDir).find((f) => /^main\.m?js$/.test(f));
  if (found === undefined) {
    throw new Error(`no main.js/main.mjs found in bundle dir ${bundleDir}`);
  }
  return found;
}

type BundleEntry =
  | { readonly relPath: string; readonly type: 'file'; readonly executable: boolean }
  | { readonly relPath: string; readonly type: 'symlink'; readonly linkname: string };

function compareArchivePaths(left: { relPath: string }, right: { relPath: string }): number {
  return Buffer.compare(Buffer.from(left.relPath, 'utf8'), Buffer.from(right.relPath, 'utf8'));
}

/** All files and safe symlinks under `dir`, as dir-relative POSIX paths, in
 * sorted order. Symlinks are preserved as links — never dereferenced — after
 * their real target is proven to remain inside the bundle root. This accepts
 * framework-produced trees such as Next standalone while retaining ADR-0005's
 * boundary against packaging arbitrary files from the deploy machine. */
function walkEntries(dir: string): BundleEntry[] {
  const out: BundleEntry[] = [];
  const realRoot = fs.realpathSync(dir);
  const visit = (sub: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      const rel = sub.length > 0 ? `${sub}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        const symlinkPath = path.join(dir, ...rel.split('/'));
        const target = fs.readlinkSync(symlinkPath);
        if (path.sep === '/' && target.includes('\\')) {
          throw new Error(
            `bundle symlink at ${rel} has an unsupported backslash target: ${target}`,
          );
        }
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(path.resolve(path.dirname(symlinkPath), target));
        } catch {
          throw new Error(`bundle symlink at ${rel} is dangling: ${target}`);
        }
        if (!isWithin(realRoot, realTarget)) {
          throw new Error(
            `bundle symlink at ${rel} escapes the bundle root: ${target} — deploy artifacts may only preserve links whose targets are inside the assembled bundle.`,
          );
        }
        const linkname = (
          path.isAbsolute(target)
            ? path.relative(fs.realpathSync(path.dirname(symlinkPath)), realTarget)
            : target
        )
          .split(path.sep)
          .join('/');
        // The realpath check above proves where the link points on THIS machine;
        // the archived link is the literal string, which every extractor
        // re-checks lexically against the unpack root. A target that leaves the
        // bundle and re-enters through an out-of-bundle alias passes the first
        // check and fails the second, so reject it here — at the cause.
        const lexicalTarget = path.resolve(path.dirname(symlinkPath), ...linkname.split('/'));
        if (!isWithin(dir, lexicalTarget)) {
          throw new Error(
            `bundle symlink at ${rel} has a target that leaves the bundle: ${linkname} — its resolved target is inside the bundle, but the link path itself walks outside and re-enters, which every extractor rejects. Point the link at the in-bundle path directly.`,
          );
        }
        out.push({ relPath: rel, type: 'symlink', linkname });
        continue;
      }
      if (entry.isDirectory()) visit(rel);
      else if (entry.isFile()) {
        const mode = fs.statSync(path.join(dir, ...rel.split('/'))).mode;
        out.push({ relPath: rel, type: 'file', executable: (mode & 0o100) !== 0 });
      } else {
        throw new Error(`bundle contains an unsupported filesystem entry: ${rel}`);
      }
    }
  };
  visit('');
  return out.sort(compareArchivePaths);
}

// ——— A minimal, deterministic USTAR + POSIX PAX writer: fixed mtime (epoch 0),
// fixed mode/uid/gid, sorted entries. PAX is used only when a path or symlink
// target exceeds USTAR's fixed fields. gzip (node:zlib) is itself deterministic
// — its header carries no timestamp — so byte-identical inputs always hash
// identically.

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

/** Splits a path into ustar's name (<=100 bytes) + prefix (<=155 bytes) fields. */
function splitUstarPath(relPath: string): { name: string; prefix: string } {
  if (Buffer.byteLength(relPath, 'utf8') <= 100) return { name: relPath, prefix: '' };
  for (let i = relPath.length - 1; i >= 0; i--) {
    if (relPath[i] !== '/') continue;
    const prefix = relPath.slice(0, i);
    const name = relPath.slice(i + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`path too long for a ustar tar entry: ${relPath}`);
}

function paxRecord(key: 'path' | 'linkpath', value: string): string {
  const payload = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(payload, 'utf8') + 1;
  while (true) {
    const record = `${length}${payload}`;
    const actualLength = Buffer.byteLength(record, 'utf8');
    if (actualLength === length) return record;
    length = actualLength;
  }
}

function ustarPathOrPlaceholder(relPath: string): { path: string; paxPath?: string } {
  try {
    splitUstarPath(relPath);
    return { path: relPath };
  } catch {
    const digest = crypto.createHash('sha256').update(relPath).digest('hex').slice(0, 32);
    return { path: `PaxEntries/${digest}`, paxPath: relPath };
  }
}

function ustarHeader(
  relPath: string,
  size: number,
  options: {
    readonly mode: number;
    readonly typeflag: '0' | '2' | 'x';
    readonly linkname?: string;
  },
): Buffer {
  const { name, prefix } = splitUstarPath(relPath);
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 100, 'utf8');
  buf.write(octal(options.mode, 8), 100, 8, 'utf8');
  buf.write(octal(0, 8), 108, 8, 'utf8'); // uid
  buf.write(octal(0, 8), 116, 8, 'utf8'); // gid
  buf.write(octal(size, 12), 124, 12, 'utf8');
  buf.write(octal(0, 12), 136, 12, 'utf8'); // mtime: fixed at epoch 0
  buf.write('        ', 148, 8, 'utf8'); // chksum placeholder (8 spaces)
  buf.write(options.typeflag, 156, 1, 'utf8');
  if (options.linkname !== undefined) buf.write(options.linkname, 157, 100, 'utf8');
  buf.write('ustar\0', 257, 6, 'utf8');
  buf.write('00', 263, 2, 'utf8');
  buf.write(prefix, 345, 155, 'utf8');

  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return buf;
}

function createDeterministicTarGz(
  entries: readonly (
    | {
        readonly relPath: string;
        readonly type: 'file';
        readonly content: Buffer;
        readonly mode: number;
      }
    | { readonly relPath: string; readonly type: 'symlink'; readonly linkname: string }
  )[],
): Buffer {
  const sorted = [...entries].sort(compareArchivePaths);
  const chunks: Buffer[] = [];
  for (const entry of sorted) {
    const archivePath = ustarPathOrPlaceholder(entry.relPath);
    const pax = [archivePath.paxPath === undefined ? '' : paxRecord('path', archivePath.paxPath)];
    if (entry.type === 'symlink' && Buffer.byteLength(entry.linkname, 'utf8') > 100) {
      pax.push(paxRecord('linkpath', entry.linkname));
    }
    const paxContent = Buffer.from(pax.join(''), 'utf8');
    if (paxContent.length > 0) {
      const digest = crypto.createHash('sha256').update(entry.relPath).digest('hex').slice(0, 32);
      chunks.push(
        ustarHeader(`PaxHeaders/${digest}`, paxContent.length, {
          mode: 0o644,
          typeflag: 'x',
        }),
      );
      chunks.push(paxContent);
      const paxPad = (512 - (paxContent.length % 512)) % 512;
      if (paxPad > 0) chunks.push(Buffer.alloc(paxPad));
    }
    if (entry.type === 'symlink') {
      chunks.push(
        ustarHeader(archivePath.path, 0, {
          mode: 0o777,
          typeflag: '2',
          // A non-empty legacy field keeps libarchive/GNU tar applying the PAX
          // linkpath override; this is the conventional long-link placeholder.
          linkname:
            Buffer.byteLength(entry.linkname, 'utf8') <= 100 ? entry.linkname : '././@LongSymLink',
        }),
      );
    } else {
      chunks.push(
        ustarHeader(archivePath.path, entry.content.length, {
          mode: entry.mode,
          typeflag: '0',
        }),
      );
      chunks.push(entry.content);
      const pad = (512 - (entry.content.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad));
    }
  }
  chunks.push(Buffer.alloc(1024)); // end-of-archive: two zero blocks
  return zlib.gzipSync(Buffer.concat(chunks));
}

/**
 * Prints the bootstrap + manifest and tars them with the bundle into a
 * deterministic artifact. If bundleDir doesn't exist (e.g. `alchemy destroy`
 * run before any build), returns a placeholder rather than throwing — the
 * artifact is never read on destroy.
 */
export function packageComputeArtifact(opts: PackageComputeArtifactOptions): ComputeArtifact {
  if (!fs.existsSync(opts.bundleDir)) {
    // Destroy-only tolerance: `alchemy destroy` never uploads the artifact, so
    // packaging must not require a prior build. A build-less DEPLOY still fails
    // later — the Deployment provider's readFileSync hits ENOENT on this empty
    // path. An explicit up-front guard belongs in the deploy entrypoint (the
    // `prisma deploy` command), which is deferred.
    return { path: '', sha256: 'absent' };
  }

  const entryFile = resolveEntry(opts.bundleDir, opts.bundleEntry);
  // Keep all caller-provided strings in JSON data rather than interpolating
  // them into executable JavaScript. The generated bootstrap is constant code,
  // so an unusual but valid address or entry filename cannot become code.
  const bootstrapData = `${JSON.stringify(
    {
      moduleEntrypoint: `./${entryFile}`,
      appEntrypoint: `./${opts.appEntry}`,
      address: opts.address,
      ...(opts.inputDocument !== undefined ? { inputDocument: opts.inputDocument } : {}),
    },
    null,
    2,
  )}\n`;
  // This text is part of the artifact's hash, so any edit to it, even to its comments, replaces
  // every compute deployment. ADR-0047 says when the Bun shim in it can be removed.
  const bootstrap = `import { readFile } from "node:fs/promises";

const boot = JSON.parse(
  await readFile(new URL("./compute.bootstrap.json", import.meta.url), "utf8"),
);

// Compute currently boots JavaScript with Bun. Its URL and URLSearchParams
// implementations accept Object.defineProperty but reject assignment to
// Node's custom-inspect symbol. SvelteKit assigns that symbol while creating a
// tracked request URL, so install a narrow setter that materializes the same
// own property Node would. Remove this compatibility shim when the upstream
// Alchemy Compute runtime owns the equivalent normalization.
if (process.versions.bun !== undefined) {
  const inspect = Symbol.for("nodejs.util.inspect.custom");
  for (const constructor of [URL, URLSearchParams]) {
    const inherited = constructor.prototype[inspect];
    Object.defineProperty(constructor.prototype, inspect, {
      configurable: true,
      get() { return inherited; },
      set(value) {
        Object.defineProperty(this, inspect, { configurable: true, value, writable: true });
      },
    });
  }
}

const main = (await import(boot.moduleEntrypoint)).default;
await main.run(boot.address, () => import(boot.appEntrypoint), boot.inputDocument);
`;
  // `address` is intrinsic artifact metadata, not dev config. It is recorded
  // twice: bootstrap data drives the boot path, while the manifest serves a
  // reader that needs the address WITHOUT executing the artifact (the local
  // Deployment provider, which learns nothing else about dev — local-dev
  // spec § 4). `listens: false` is the same kind of metadata, for the local
  // Compute emulator's readiness check. The platform still reads only
  // `entrypoint` from the manifest.
  const manifest = `${JSON.stringify(
    {
      manifestVersion: MANIFEST_VERSION,
      entrypoint: 'bootstrap.js',
      address: opts.address,
      ...(opts.listens === false ? { listens: false } : {}),
    },
    null,
    2,
  )}\n`;

  const files: (
    | { relPath: string; type: 'file'; content: Buffer; mode: number }
    | { relPath: string; type: 'symlink'; linkname: string }
  )[] = walkEntries(opts.bundleDir).map((entry) =>
    entry.type === 'symlink'
      ? entry
      : {
          relPath: entry.relPath,
          type: 'file',
          content: fs.readFileSync(path.join(opts.bundleDir, ...entry.relPath.split('/'))),
          mode: entry.executable ? 0o755 : 0o644,
        },
  );
  files.push({
    relPath: 'bootstrap.js',
    type: 'file',
    content: Buffer.from(bootstrap, 'utf8'),
    mode: 0o644,
  });
  files.push({
    relPath: 'compute.bootstrap.json',
    type: 'file',
    content: Buffer.from(bootstrapData, 'utf8'),
    mode: 0o644,
  });
  files.push({
    relPath: 'compute.manifest.json',
    type: 'file',
    content: Buffer.from(manifest, 'utf8'),
    mode: 0o644,
  });
  // Disable bun's runtime auto-install for every Compute artifact. An app's
  // build produces a self-contained entry with its dependencies inlined
  // (ADR-0005), so nothing needs fetching at boot; this guards against a stray
  // optional `require` (e.g. a Next standalone's `sharp`/`@next/swc`) making
  // bun fetch a linux binary at boot and fill the tiny disk (ENOSPC -> reboot
  // loop). bun reads bunfig from the process CWD, which is the artifact root
  // at boot.
  files.push({
    relPath: 'bunfig.toml',
    type: 'file',
    content: Buffer.from('[install]\nauto = "disable"\n', 'utf8'),
    mode: 0o644,
  });

  const gz = createDeterministicTarGz(files);
  const sha256 = crypto.createHash('sha256').update(gz).digest('hex');

  // The output path must be content-addressed AND per-user. Content-addressed
  // so the local dev loop can memoize on it (a converge re-hashes and
  // re-extracts nothing when the bytes didn't move). Per-user
  // because a fixed shared dir under os.tmpdir() is owned by whichever OS
  // user creates it first — everyone else's writes fail EACCES. uid is -1
  // on Windows — still a valid, deterministic directory name.
  const outDir = path.join(
    os.tmpdir(),
    `prisma-composer-compute-${String(os.userInfo().uid)}`,
    sha256.slice(0, 16),
  );
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${opts.id}.tar.gz`);
  // Write-then-rename so concurrent same-content runs race benignly: each
  // writes identical bytes to its own temp file and the rename atomically
  // replaces, never exposing a half-written artifact.
  const tmpPath = path.join(outDir, `.${opts.id}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmpPath, gz);
  fs.renameSync(tmpPath, outPath);

  return { path: outPath, sha256 };
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function bootDataUnreadableError(artifactDir: string, reason: string): Error {
  return new Error(
    `the artifact unpacked in ${artifactDir} has an unreadable compute.bootstrap.json (${reason}) — repackage it with a current @prisma/composer.`,
  );
}

/**
 * The input document, as a JSON value, that `packageComputeArtifact` wrote
 * into an unpacked artifact's `compute.bootstrap.json`, or `undefined` for a
 * service that declares no input.
 */
export function readComputeInputDocument(artifactDir: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(path.join(artifactDir, 'compute.bootstrap.json'), 'utf8');
  } catch (error) {
    const code = errorCode(error);
    throw bootDataUnreadableError(
      artifactDir,
      code === 'ENOENT'
        ? 'the file is missing'
        : `the file could not be read (${code ?? String(error)})`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw bootDataUnreadableError(artifactDir, 'it is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw bootDataUnreadableError(artifactDir, 'it is not a JSON object');
  }
  return 'inputDocument' in parsed ? parsed.inputDocument : undefined;
}
