import { inputDocumentRuntimeDependencies } from '@internal/input-document/bundling';
import { baseConfig } from '@internal/tsdown-config';
import { defineConfig } from 'tsdown';

// A resolve hook rewrites the framework internals in this map to the public
// `@prisma/composer` subpaths and marks them external, so an app that has one
// framework copy runs one, and the types name `@prisma/composer`. Every other
// internal is inlined from its built dist. For framework code that is safe
// because it is plain functions and registered symbols, which work across
// copies (ADR-0076).
// `@internal/foundation/arktype` has to stay out of the map: `field()` and
// `secretString()` must use the same ArkType as the schemas of `email()` and
// `auth()` they go into, which is this package's, and
// `@prisma/composer/arktype` uses the app's.
const FRAMEWORK: Record<string, string> = {
  '@internal/foundation/casts': '@prisma/composer/casts',
  '@internal/foundation/secret': '@prisma/composer',
  '@internal/foundation/pointer': '@prisma/composer',
  '@internal/foundation/assertions': '@prisma/composer/assertions',
  '@internal/foundation/zod': '@prisma/composer/zod',
  '@internal/core/config': '@prisma/composer/config',
  '@internal/core/deploy': '@prisma/composer/deploy',
  '@internal/core/testing': '@prisma/composer/testing',
  '@internal/core': '@prisma/composer',
  '@internal/service-rpc': '@prisma/composer/service-rpc',
  '@internal/http': '@prisma/composer/http',
  '@internal/node/control': '@prisma/composer/node/control',
  '@internal/node': '@prisma/composer/node',
  '@internal/nextjs/control': '@prisma/composer/nextjs/control',
  '@internal/nextjs': '@prisma/composer/nextjs',
};
const externalizeFramework = {
  name: 'externalize-framework-internals',
  resolveId(id: string) {
    const pub = FRAMEWORK[id];
    if (pub) return { id: pub, external: true as const };
    return null;
  },
};

// rpc contract satisfaction is nominal (a contract satisfies only itself),
// so the auth bundles must share the ONE email-module instance the `email()`
// module ships as — inlining @internal/email into dist/auth would mint a
// second `emailSendContract` and every `auth()` ← `email()` wiring would
// fail Load. Rewrites to this package's own ./email subpath (Node/Bun
// package self-reference).
const EMAIL_SELF: Record<string, string> = {
  '@internal/email/testing': '@prisma/composer-prisma-cloud/email/testing',
  '@internal/email': '@prisma/composer-prisma-cloud/email',
};
const externalizeEmailToSelf = {
  name: 'externalize-email-to-self',
  resolveId(id: string) {
    const pub = EMAIL_SELF[id];
    if (pub) return { id: pub, external: true as const };
    return null;
  },
};

// Every pass sets its own plugins, so each list starts from the base config's.
const plugins = [baseConfig.plugins, externalizeFramework];
const pluginsWithEmailToSelf = [...plugins, externalizeEmailToSelf];

// Three passes, mirroring the pre-consolidation layout: 1. library entries;
// 2. cron index into dist/cron/ (cronScheduler resolves
// `./scheduler-service.mjs` relative to the calling code's directory);
// 3. the standalone programs, re-emitted from @internal/cron's dist where
// scheduler-entrypoint was already fully inlined by that package's own build.
const targetDist = '../../1-prisma-cloud/1-extensions/target/dist';
const authDist = '../../1-prisma-cloud/2-shared-modules/auth/dist';
const cronDist = '../../1-prisma-cloud/2-shared-modules/cron/dist';
const storageDist = '../../1-prisma-cloud/2-shared-modules/storage/dist';
const emailDist = '../../1-prisma-cloud/2-shared-modules/email/dist';
const streamsDist = '../../1-prisma-cloud/2-shared-modules/streams/dist';
const devEmulatorsDist = '../../1-prisma-cloud/0-lowering/dev-emulators/dist';
const localTargetDist = '../../1-prisma-cloud/0-lowering/local-target/dist';
export default defineConfig([
  {
    ...baseConfig,
    entry: {
      index: 'src/exports/index.ts',
      control: 'src/exports/control.ts',
      'local-target': 'src/exports/local-target.ts',
      orm: 'src/exports/orm.ts',
      testing: 'src/exports/testing.ts',
    },
    exports: false,
    clean: true,
    skipNodeModulesBundle: false,
    // The control entry loads this package's own `./local-target` on demand.
    external: [/^@prisma\/composer-prisma-cloud(\/|$)/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    ...baseConfig,
    entry: { index: 'src/exports/cron.ts' },
    outDir: 'dist/cron',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    ...baseConfig,
    dts: false,
    entry: {
      'scheduler-service': `${cronDist}/scheduler-service.mjs`,
      'scheduler-entrypoint': `${cronDist}/scheduler-entrypoint.mjs`,
    },
    outDir: 'dist/cron',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // Re-emitted from @internal/prisma-cloud's dist: the module a `config()` Service's boot
    // wrapper is built from. It ships as a FILE beside control.mjs, because `config()`
    // resolves `./template-service.mjs` against its own file.
    ...baseConfig,
    dts: false,
    entry: { 'template-service': `${targetDist}/template-service.mjs` },
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // Re-emitted from @internal/dev-emulators' and @internal/local-target's
    // dist (spec § 2's publish note): the daemon programs `ensureDaemon`
    // spawns, and the program that stops an app as `prisma dev` exits, need a
    // resolvable entry inside a PUBLISHED install's own dependency tree — the
    // private `@internal/*` packages are never installed standalone.
    // outDir is the DEFAULT `dist` (not a subdirectory): `readOwnVersion()`
    // (baked into every one of these programs AND into this package's own
    // `local-target.mjs`, which calls `ensureDaemon`) resolves
    // `../package.json` relative to its own file — both sides must sit at
    // the SAME depth under `dist/` or they read different package.json
    // files and disagree on "own version", breaking `ensureDaemon`'s
    // staleness check.
    ...baseConfig,
    dts: false,
    entry: {
      'compute-main': `${devEmulatorsDist}/compute-main.mjs`,
      'buckets-main': `${devEmulatorsDist}/buckets-main.mjs`,
      'postgres-main': `${devEmulatorsDist}/postgres-main.mjs`,
      'stop-app-main': `${localTargetDist}/stop-app-main.mjs`,
    },
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    ...baseConfig,
    entry: { index: 'src/exports/storage.ts' },
    outDir: 'dist/storage',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    ...baseConfig,
    dts: false,
    entry: {
      'storage-service': `${storageDist}/storage-service.mjs`,
      'storage-entrypoint': `${storageDist}/storage-entrypoint.mjs`,
    },
    outDir: 'dist/storage',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    // `bun` is a runtime builtin — keep it external in the re-emitted entrypoint.
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // The /storage/testing local stand-in — inlines @internal/storage/testing's
    // engine; `bun` stays external (the store uses Bun's SQL + Bun.serve).
    ...baseConfig,
    entry: { testing: 'src/exports/storage-testing.ts' },
    outDir: 'dist/storage',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    ...baseConfig,
    entry: { index: 'src/exports/email.ts' },
    outDir: 'dist/email',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // Re-emitted from @internal/email's dist, where email-entrypoint was
    // already fully inlined (nodemailer + arktype) by that package's own
    // build; `bun` stays external (the pg outbox store uses Bun's SQL, the
    // server Bun.serve).
    ...baseConfig,
    dts: false,
    entry: {
      'email-service': `${emailDist}/email-service.mjs`,
      'email-entrypoint': `${emailDist}/email-entrypoint.mjs`,
    },
    outDir: 'dist/email',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // The /email/testing local stand-in — inlines @internal/email/testing's
    // engine; `bun` stays external (Bun.serve).
    ...baseConfig,
    entry: { testing: 'src/exports/email-testing.ts' },
    outDir: 'dist/email',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    ...baseConfig,
    entry: {
      index: 'src/exports/auth.ts',
      pack: 'src/exports/auth-pack.ts',
      runtime: 'src/exports/auth-runtime.ts',
    },
    outDir: 'dist/auth',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins: pluginsWithEmailToSelf,
  },
  {
    // Re-emitted from @internal/auth's dist, where auth-entrypoint was
    // already fully inlined (better-auth + jose + pg) by that package's own
    // build; `bun` stays external (the store uses Bun's SQL, the server
    // Bun.serve). auth-service.mjs ships as a FILE beside index.mjs —
    // authService resolves `./auth-service.mjs` via import.meta.url.
    ...baseConfig,
    dts: false,
    entry: {
      'auth-service': `${authDist}/auth-service.mjs`,
      'auth-entrypoint': `${authDist}/auth-entrypoint.mjs`,
    },
    outDir: 'dist/auth',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // The /auth/testing local stand-in — inlines @internal/auth/testing's
    // engine; `bun` stays external (Bun.serve + Bun's SQL).
    ...baseConfig,
    entry: { testing: 'src/exports/auth-testing.ts' },
    outDir: 'dist/auth',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins: pluginsWithEmailToSelf,
  },
  {
    ...baseConfig,
    entry: { index: 'src/exports/streams.ts' },
    outDir: 'dist/streams',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // Re-emitted from @internal/streams' dist, where streams-entrypoint was
    // already fully inlined (the streams server + its dynamic-import chain) by
    // that package's own build.
    ...baseConfig,
    dts: false,
    entry: {
      'streams-service': `${streamsDist}/streams-service.mjs`,
      'streams-entrypoint': `${streamsDist}/streams-entrypoint.mjs`,
    },
    outDir: 'dist/streams',
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
  {
    // The /streams/testing local stand-in (@prisma/streams-local, already
    // inlined by @internal/streams' own build).
    ...baseConfig,
    entry: { testing: 'src/exports/streams-testing.ts' },
    outDir: 'dist/streams',
    exports: false,
    clean: false,
    // Under Node, the stand-in loads these from the folder of the file it is bundled into.
    copy: `${streamsDist}/hash_vendor`,
    skipNodeModulesBundle: false,
    external: [/^bun$/, /^bun:/],
    noExternal: [/^@internal\//, ...inputDocumentRuntimeDependencies],
    plugins,
  },
]);
