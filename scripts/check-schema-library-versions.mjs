#!/usr/bin/env node
// An app may hold two versions of ArkType, or a version other than ours. pnpm
// and Yarn then install a second copy of @prisma/composer, whose types must
// still fit those of the first, and the modules of @prisma/composer-prisma-cloud
// must load beside the app's ArkType (ADR-0076).
//
// This check packs the public packages, installs them with each package manager
// into the app under ./schema-library-versions, type-checks it, and imports the
// modules. pnpm in this workspace has one copy, so nothing else shows the break.
//
// Requires the public packages to be built and network access to the registry.
//
// Usage: node scripts/check-schema-library-versions.mjs [--keep] [<shape>...]

import { execFile, execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = join(repoRoot, 'scripts/schema-library-versions');
const cloudManifest = readJson(
  join(repoRoot, 'packages/9-public/composer-prisma-cloud/package.json'),
);
const { version } = cloudManifest;
const OTHER_VERSION = '0.0.1-other';

const composerManifest = readJson(join(repoRoot, 'packages/9-public/composer/package.json'));
const [ARKTYPE_LOWEST] = composerManifest.peerDependencies.arktype.match(/\d+\.\d+\.\d+/);
// What the Prisma Cloud package gets, as in an app whose lockfile holds an older one for itself.
const CLOUDS_ARKTYPE = '2.2.10';
const ARKTYPE_3_LOWEST = '3.0.0';
const ARKTYPE_3 = '3.0.11';
const [ZOD_LOWEST] = composerManifest.peerDependencies.zod.match(/\d+\.\d+\.\d+/);
const ZOD_NEWER = '4.6.7';

const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const CONCURRENT_SHAPES = 3;

const PNPM = ['npx', '--yes', 'pnpm@10.27.0'];
const YARN = ['npx', '--yes', '@yarnpkg/cli-dist@4.12.0'];
const NPM = ['npm'];
const BUN = ['bun'];

/**
 * `gateway` is the app and `quotes` the service it imports; each gets the
 * ArkType it names, or none. Without `workspace`, both are in one package.
 * `checkLibraries` also checks our own declaration files, which `skipLibCheck`
 * leaves out. Those of other libraries may conflict with each other, as two
 * releases of ArkType 2 or of @types/node do. `oneCopy` is for the package
 * managers that install one copy of @prisma/composer. Their type check also
 * writes declaration files, which TypeScript refuses for the types of a nested
 * copy. `mixed` installs two versions of @prisma/composer. `typescript` is for the version a new app gets, where it is
 * not the one we build with.
 */
const SHAPES = [
  { name: 'pnpm-arktype-3', manager: PNPM, gateway: ARKTYPE_3, checkLibraries: true },
  { name: 'pnpm-arktype-lowest', manager: PNPM, gateway: ARKTYPE_LOWEST, typescript: '^7.1.2' },
  { name: 'yarn-arktype-3', manager: YARN, gateway: ARKTYPE_3, checkLibraries: true },
  { name: 'yarn-arktype-lowest', manager: YARN, gateway: ARKTYPE_LOWEST },
  {
    name: 'pnpm-workspace-3-and-lowest',
    manager: PNPM,
    workspace: true,
    gateway: ARKTYPE_3,
    quotes: ARKTYPE_LOWEST,
  },
  {
    name: 'yarn-workspace-3-and-lowest',
    manager: YARN,
    workspace: true,
    gateway: ARKTYPE_3,
    quotes: ARKTYPE_LOWEST,
  },
  {
    name: 'pnpm-workspace-one-without',
    manager: PNPM,
    workspace: true,
    quotes: ARKTYPE_LOWEST,
  },
  {
    name: 'pnpm-workspace-two-zods',
    manager: PNPM,
    workspace: true,
    gateway: CLOUDS_ARKTYPE,
    quotes: CLOUDS_ARKTYPE,
    zod: { gateway: ZOD_NEWER, quotes: ZOD_LOWEST },
  },
  { name: 'npm-arktype-lowest', manager: NPM, gateway: ARKTYPE_LOWEST, oneCopy: true },
  { name: 'npm-arktype-3-lowest', manager: NPM, gateway: ARKTYPE_3_LOWEST, oneCopy: true },
  { name: 'npm-arktype-3', manager: NPM, gateway: ARKTYPE_3, oneCopy: true },
  { name: 'bun-arktype-3', manager: BUN, gateway: ARKTYPE_3, oneCopy: true },
  { name: 'pnpm-two-composer-versions', manager: PNPM, gateway: ARKTYPE_LOWEST, mixed: true },
];

/** An error in our declaration files, in the app itself, or in how `tsc` was called. */
const OUR_ERROR =
  /^(?:.*node_modules\/@prisma\/composer(?:-prisma-cloud)?\/dist\/[^(]+\(\d+,\d+\): |packages\/.*|)error TS/;

const MODULES = ['auth', 'cron', 'email', 'storage', 'streams'];

const TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'Preserve',
    moduleResolution: 'bundler',
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    types: ['bun'],
  },
  include: ['packages/*/*.ts'],
};

let work;

function fail(message) {
  throw new Error(message);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

// `pnpm run` hands this repository's `node-linker` down to nested installs, and
// `hoisted` merges the copies this check is about.
const INSTALL_ENV = { ...process.env, npm_config_node_linker: 'isolated' };

function run([program, ...args], cwd) {
  const options = {
    cwd,
    env: INSTALL_ENV,
    maxBuffer: 64 * 1024 * 1024,
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  };
  return new Promise((settle) => {
    execFile(program, args, options, (error, stdout, stderr) => {
      const timedOut = error?.killed ? `\nstopped after ${COMMAND_TIMEOUT_MS / 1000}s` : '';
      settle({
        ok: error === null,
        ended: error === null || typeof error.code === 'number',
        output: `${stdout}${stderr}${timedOut || (error?.message ?? '')}`,
      });
    });
  });
}

function pack(name) {
  const destination = join(work, 'tarballs', name);
  mkdirSync(destination, { recursive: true });
  execFileSync('pnpm', ['pack', '--pack-destination', destination], {
    cwd: join(repoRoot, 'packages/9-public', name),
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return join(destination, readdirSync(destination)[0]);
}

function unpack(tarball, name) {
  const directory = join(work, 'unpacked', name);
  mkdirSync(directory, { recursive: true });
  execFileSync('tar', ['-xzf', tarball, '-C', directory]);
  return join(directory, 'package');
}

/** `@prisma/composer` as another release of it would be. */
function repackAsOtherVersion(tarball) {
  const directory = unpack(tarball, 'composer-other');
  const manifestPath = join(directory, 'package.json');
  writeJson(manifestPath, { ...readJson(manifestPath), version: OTHER_VERSION });
  const declared = `type ComposerVersion = '${version}'`;
  let stamped = 0;
  for (const path of globSync(join(directory, 'dist/**/*.d.mts'))) {
    const source = readFileSync(path, 'utf-8');
    if (!source.includes(declared)) continue;
    writeFileSync(path, source.replace(declared, `type ComposerVersion = '${OTHER_VERSION}'`));
    stamped++;
  }
  if (stamped !== 1) fail(`${stamped} declaration files hold ${declared}, expected one`);
  const other = join(work, 'tarballs/composer-other.tgz');
  execFileSync('tar', ['-czf', other, '-C', dirname(directory), 'package']);
  return other;
}

/**
 * Every declaration file declares the brands it uses, so none is `any` where only that file is
 * loaded, and holds nothing that is a different type in every installed copy.
 */
function checkBrandsAreDeclared(tarball, name) {
  const directory = unpack(tarball, name);
  let used = 0;
  for (const path of globSync(join(directory, 'dist/**/*.d.mts'))) {
    const source = readFileSync(path, 'utf-8');
    const declared = new Set(
      [...source.matchAll(/readonly ["']([^"']+)["']: unique symbol;/g)].map(([, key]) => key),
    );
    for (const [, key] of source.matchAll(/PrismaComposerBrands\[["']([^"']+)["']\]/g)) {
      used++;
      if (!declared.has(key)) fail(`${path} uses the brand ${key} and does not declare it`);
    }
    const hidden = source.match(/^\s+(?:#private;|private |protected ).*$/m);
    if (hidden) {
      fail(`${path} has a class that differs in every installed copy, by its member: ${hidden[0]}`);
    }
    const ownSymbol = source.match(/const \w+: unique symbol/);
    if (ownSymbol) fail(`${path} has a brand of its own in every installed copy: ${ownSymbol[0]}`);
  }
  if (used === 0) fail(`${name} uses no brand, so this check looks for the wrong text`);
}

/**
 * A file that names the types of every public entry, so that a type check reads all our
 * declaration files. It is not part of the app's own type check: one entry can declare a brand
 * that another has lost, and the app has to notice the loss.
 */
function typesOfEveryEntry() {
  const entries = ['composer', 'cloud'].flatMap((unpacked) => {
    const directory = join(work, 'unpacked', unpacked, 'package');
    const { name, exports } = readJson(join(directory, 'package.json'));
    return Object.entries(exports)
      .filter(([, path]) => existsSync(join(directory, path.replace(/\.mjs$/, '.d.mts'))))
      .filter(([, path]) => path.endsWith('.mjs'))
      .map(([subpath]) => name + subpath.slice(1));
  });
  return entries.map((entry, i) => `export type * as entry${i} from '${entry}';\n`).join('');
}

async function install(shape, tarballs) {
  const { name, manager, workspace, gateway, quotes, mixed, checkLibraries } = shape;
  const zod = shape.zod ?? (checkLibraries ? { gateway: ZOD_NEWER } : {});
  const app = join(work, name);
  mkdirSync(join(app, 'packages'), { recursive: true });
  cpSync(join(fixture, 'gateway'), join(app, 'packages/gateway'), { recursive: true });
  cpSync(join(fixture, 'quotes'), join(app, 'packages/quotes'), { recursive: true });

  mkdirSync(join(app, 'packages/gateway/entries'));
  writeFileSync(join(app, 'packages/gateway/entries/all.ts'), typesOfEveryEntry());

  const file = (path) => `file:${path}`;
  const composer = {
    '@prisma/composer': file(mixed ? tarballs.other : tarballs.composer),
    '@prisma/composer-prisma-cloud': file(tarballs.cloud),
  };
  const orm = Object.fromEntries(
    Object.entries(cloudManifest.devDependencies).filter(
      ([dependency]) => dependency.startsWith('@prisma/orm-') || dependency === 'pg',
    ),
  );
  const orms = {
    ...orm,
    '@prisma/orm-toolchain': cloudManifest.dependencies['@prisma/orm-toolchain'],
  };
  const libraries = (arktype, zodVersion) => ({
    ...(arktype === undefined ? {} : { arktype }),
    ...(zodVersion === undefined ? {} : { zod: zodVersion }),
  });
  const tools = {
    typescript: shape.typescript ?? '^6.0.3',
    '@types/bun': '^1.3.13',
    '@types/pg': '^8.20.0',
  };
  const ofCloud = (dependency) =>
    `@prisma/composer-prisma-cloud${manager === YARN ? '/' : '>'}${dependency}`;
  const cloudsOwn = {
    [ofCloud('@prisma/composer')]: file(tarballs.composer),
    [ofCloud('arktype')]: CLOUDS_ARKTYPE,
  };
  const everyComposer = { '@prisma/composer': file(tarballs.composer) };

  const root = { name: 'root', private: true, type: 'module', devDependencies: tools };
  if (workspace) {
    const member = (memberName, dependencies) =>
      writeJson(join(app, 'packages', memberName, 'package.json'), {
        name: memberName,
        version: '1.0.0',
        private: true,
        type: 'module',
        dependencies: { ...composer, ...orms, ...dependencies },
      });
    member('gateway', { ...libraries(gateway, zod.gateway), quotes: 'workspace:*' });
    member('quotes', libraries(quotes, zod.quotes));
  } else {
    root.dependencies = { ...composer, ...orms, ...libraries(gateway, zod.gateway) };
  }

  if (manager === PNPM) {
    root.pnpm = { overrides: cloudsOwn };
    writeFileSync(
      join(app, 'pnpm-workspace.yaml'),
      workspace ? 'packages:\n  - packages/*\n' : 'packages: []\n',
    );
  } else if (manager === YARN) {
    root.resolutions = cloudsOwn;
    if (workspace) root.workspaces = ['packages/*'];
    writeFileSync(
      join(app, '.yarnrc.yml'),
      'nodeLinker: node-modules\nenableImmutableInstalls: false\nenableScripts: false\nnpmMinimalAgeGate: 0\n',
    );
    writeFileSync(join(app, 'yarn.lock'), '');
  } else {
    root.overrides = everyComposer;
  }
  writeJson(join(app, 'package.json'), root);
  writeJson(join(app, 'tsconfig.json'), {
    ...TSCONFIG,
    compilerOptions: {
      ...TSCONFIG.compilerOptions,
      ...(workspace ? {} : { paths: { 'quotes/*': ['./packages/quotes/*'] } }),
    },
  });
  writeJson(join(app, 'tsconfig.entries.json'), {
    extends: './tsconfig.json',
    compilerOptions: { skipLibCheck: false },
    include: [...TSCONFIG.include, 'packages/gateway/entries/all.ts'],
  });

  const { ok, output } = await run([...manager, 'install'], app);
  if (!ok) fail(`[${name}] the install failed:\n${output}`);
  return app;
}

/** The @prisma/composer that each package of the app, and the Prisma Cloud package in it, resolves. */
function composerCopies(app, workspace) {
  const packages = workspace ? ['packages/gateway', 'packages/quotes'] : ['.'];
  const copies = new Set();
  for (const directory of packages) {
    for (const dependent of ['', '@prisma/composer-prisma-cloud']) {
      const from = dependent
        ? realpathSync(resolvePackage(join(app, directory), dependent))
        : join(app, directory);
      copies.add(realpathSync(resolvePackage(from, '@prisma/composer')));
    }
  }
  return copies.size;
}

function resolvePackage(from, name) {
  for (let directory = realpathSync(from); ; directory = dirname(directory)) {
    const [found] = globSync(join(directory, 'node_modules', name, 'package.json'));
    if (found !== undefined) return dirname(found);
    if (directory === dirname(directory)) fail(`${name} is not installed for ${from}`);
  }
}

function typecheck(app, ...options) {
  return run(['node', 'node_modules/typescript/bin/tsc', '--noEmit', ...options], app);
}

async function checkLoads(name, app, workspace, runtime) {
  const from = join(app, workspace ? 'packages/gateway' : '.');
  const imports = MODULES.map(
    (module) => `await import('@prisma/composer-prisma-cloud/${module}');`,
  );
  const input = pathToFileURL(join(app, 'packages/quotes/input.ts')).href;
  const useHelpers = `
    const { quotesInput } = await import(${JSON.stringify(input)});
    const { issues = [] } = quotesInput['~standard'].validate({ source: 1, retries: 'x', apiKey: 'k' });
    const refused = Array.from(issues, ({ path }) => String(path[0])).sort().join();
    if (refused !== 'apiKey,retries,source') throw new Error('the input refused: ' + refused);
  `;
  const { ok, output } = await run(
    [...runtime, '-e', `${imports.join('\n')}\n${useHelpers}\nprocess.exit(0);`],
    from,
  );
  if (!ok) fail(`[${name}] the modules did not load under ${runtime[0]}:\n${output}`);
}

async function checkShape(shape, tarballs) {
  const { name, workspace = false, oneCopy, mixed, checkLibraries } = shape;
  process.stderr.write(`[${name}] installing\n`);
  const app = await install(shape, tarballs);

  if (mixed) {
    const { ok, output } = await typecheck(app);
    const named = `Type '"${version}"' is not assignable to type '"${OTHER_VERSION}"'.`;
    if (ok) fail(`[${name}] two versions of Composer pass the type check`);
    if (!output.includes(named)) fail(`[${name}] no error says ${named}\n${output}`);
    process.stderr.write(`[${name}] OK: the type check names both versions\n`);
    return;
  }

  await Promise.all([
    checkLoads(name, app, workspace, ['node', '--input-type=module']),
    checkLoads(name, app, workspace, ['bun']),
  ]);
  if (!oneCopy && composerCopies(app, workspace) === 1) {
    fail(`[${name}] has one copy of @prisma/composer, so it proves nothing about two`);
  }
  const { ok, output } = await typecheck(app, ...(oneCopy ? ['--declaration'] : []));
  if (!ok) fail(`[${name}] tsc failed:\n${output}`);
  if (checkLibraries) {
    const libraries = await typecheck(app, '--project', 'tsconfig.entries.json');
    if (!libraries.ended) fail(`[${name}] tsc did not end:\n${libraries.output}`);
    const ours = libraries.output.split('\n').filter((line) => OUR_ERROR.test(line));
    if (ours.length > 0)
      fail(`[${name}] the type check of our declaration files failed:\n${ours.join('\n')}`);
  }
  process.stderr.write(`[${name}] OK\n`);
}

const args = process.argv.slice(2);
const wanted = args.filter((argument) => argument !== '--keep');
const unknown = wanted.filter((name) => !SHAPES.some((shape) => shape.name === name));
if (unknown.length > 0) {
  process.stderr.write(
    `No such shape: ${unknown.join(', ')}. The shapes are ${SHAPES.map(({ name }) => name).join(', ')}.\n`,
  );
  process.exit(1);
}
work = realpathSync(mkdtempSync(join(tmpdir(), 'schema-library-versions-')));
const composer = pack('composer');
const cloud = pack('composer-prisma-cloud');
checkBrandsAreDeclared(composer, 'composer');
checkBrandsAreDeclared(cloud, 'cloud');
const tarballs = { composer, cloud, other: repackAsOtherVersion(composer) };
const queue = SHAPES.filter(({ name }) => wanted.length === 0 || wanted.includes(name));
const failures = [];
const worker = async () => {
  for (let shape = queue.shift(); shape !== undefined; shape = queue.shift()) {
    await checkShape(shape, tarballs).catch((error) => failures.push(error.message));
  }
};
await Promise.all(Array.from({ length: CONCURRENT_SHAPES }, worker));
if (failures.length > 0) {
  process.stderr.write(`\n${failures.map((failure) => `FAIL: ${failure}`).join('\n\n')}\n`);
  process.stderr.write(`The installs are in ${work}\n`);
  process.exit(1);
}
if (args.includes('--keep')) process.stderr.write(`The installs are in ${work}\n`);
else rmSync(work, { recursive: true, force: true });
