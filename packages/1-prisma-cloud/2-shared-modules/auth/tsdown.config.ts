import { inputDocumentRuntimeDependencies } from '@internal/input-document/bundling';
import { baseConfig } from '@internal/tsdown-config';
import { defineConfig } from 'tsdown';

// Mirrors email's multi-pass shape (email/tsdown.config.ts): index +
// auth-service in one pass at the dist root (authService resolves
// `./auth-service.mjs` from the code that calls it, via import.meta.url)
// plus the pack and its runtime extension; auth-entrypoint fully inlined and standing alone; testing
// (the local stand-in) in its own pass. `bun` stays external everywhere it's
// reached (a runtime builtin, ADR-0008); `@internal/`/`@prisma/`/`arktype`/
// `@standard-schema/`/`better-auth`/`jose`/`pg` are inlined so the
// entrypoint/testing bundles are otherwise self-contained, except for the
// Prisma ORM (`@prisma/orm-*`), which is never inlined. Hand-maintained
// `package.json#exports` per the exports-entrypoints rule's multi-pass
// exception.
export default defineConfig([
  {
    ...baseConfig,
    entry: {
      index: 'src/exports/index.ts',
      'auth-service': 'src/exports/auth-service.ts',
      pack: 'src/exports/pack.ts',
      runtime: 'src/exports/runtime.ts',
    },
    exports: false,
    clean: true,
  },
  {
    ...baseConfig,
    entry: { 'auth-entrypoint': 'src/exports/auth-entrypoint.ts' },
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    // better-auth lazy-imports optional kysely dialects; without this the
    // bundle splits into sibling chunk files the deploy packager never
    // ships. One entry, one file.
    outputOptions: { inlineDynamicImports: true },
    external: [/^bun$/, /^bun:/],
    noExternal: [
      /^@internal\//,
      ...inputDocumentRuntimeDependencies,
      // `@prisma/orm-*` (the Prisma ORM shells) are excluded: this entrypoint
      // must not carry the ORM, which the app resolves from its own facade.
      /^@prisma\/(?!orm-)/,
      /^arktype/,
      /^@standard-schema\//,
      /^better-auth/,
      /^@better-auth\//,
      /^jose/,
      /^pg/,
    ],
    // The JS bundle still inlines arktype/arkregex (noExternal above) so the
    // deployed entrypoint stays self-contained. The DECLARATION bundle is a
    // separate rolldown pass that walks arkregex's .d.ts re-export chain
    // (arktype -> arkregex `charset.d.ts` importing `StringDigit` from
    // `escape.d.ts`) and hits a rolldown dts-bundling bug there — unrelated
    // to this package's own types (this entrypoint's own `.d.mts` is an
    // empty stub; it exports nothing, see auth-entrypoint.ts). `deps.dts`
    // scopes an override to the declaration pass only, so arktype/arkregex
    // are left as unbundled references there without touching the runtime
    // JS bundling above.
    deps: { dts: { neverBundle: [/^arktype/, /^arkregex/] } },
  },
  {
    ...baseConfig,
    entry: { testing: 'src/exports/testing.ts' },
    exports: false,
    clean: false,
    skipNodeModulesBundle: false,
    // Same single-file requirement as the entrypoint pass (see above).
    outputOptions: { inlineDynamicImports: true },
    external: [/^bun$/, /^bun:/],
    noExternal: [
      /^@internal\//,
      ...inputDocumentRuntimeDependencies,
      // The ORM stays external: the published package declares
      // `@prisma/orm-postgres` as a peer and `@prisma/orm-toolchain` as a
      // dependency, so npm installs one copy of each (ADR-0046).
      /^@prisma\/(?!orm-)/,
      /^arktype/,
      /^@standard-schema\//,
      /^better-auth/,
      /^@better-auth\//,
      /^jose/,
      /^pg/,
    ],
    // Same declaration-pass workaround as the entrypoint pass above — this
    // one DOES matter: `./testing`'s exported types (`LocalAuthServer`,
    // `CapturedAuthEmail`) are real public API, consumed by
    // `composer-prisma-cloud/src/exports/auth-testing.ts`.
    deps: { dts: { neverBundle: [/^arktype/, /^arkregex/] } },
  },
]);
