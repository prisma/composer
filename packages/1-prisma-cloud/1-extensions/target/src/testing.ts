/**
 * Prisma Cloud's integration-test seam (testing.md § Integration).
 * `bootstrapService` boots a compute service's real entry in-process against a
 * caller-chosen Config, writing that Config to the environment with the exact
 * `configRows` the deploy boot uses — so `load()` reads it identically to a
 * deployed process. Target-specific, and here rather than in core, because
 * writing the environment is this extension's serializer's job; nothing about
 * this reaches the production runtime (`compute()` ships only `run`/`load`).
 */

import type {
  BuildAdapter,
  Config,
  Deps,
  Expose,
  InputBindingOf,
  Params,
  RunnableServiceNode,
} from '@internal/core';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { configRows, serializeInput } from './serializer.ts';

/** What `bootstrapService` hands back: a live, driveable instance of the booted entry. */
export interface BootstrappedService {
  readonly url: string;
  readonly fetch: typeof fetch;
}

/**
 * `bootstrapService`'s config: core's Config plus the service's provision-time
 * `input` binding (ADR-0042) — required exactly when the service declares an
 * input schema, exactly like `provision()`. The binding rides the same
 * deploy-side path a real deploy takes (`serializeInput`: resolve, validate
 * with pointers in place, one document row of markers), so `input()` in
 * the booted entry reads it identically to a deployed process.
 */
export interface BootstrapConfig<
  I extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
> extends Config {
  readonly input?: InputBindingOf<I>;
}

async function importBuiltEntry(build: BuildAdapter): Promise<void> {
  const { module, entry } = build;
  if (module === undefined || entry === undefined) {
    throw new Error(
      `bootstrapService(): the "${build.type}" build declares no module-relative entry; pass a boot function.`,
    );
  }
  await import(new URL(entry, module).href);
}

/**
 * Boots `service`'s real entry against `config`, in-process. By default the
 * entry is `service.build.entry` resolved against `service.build.module` —
 * exactly how the printed deploy bootstrap imports it (see `@internal/lowering`'s
 * artifact.ts) — which fits a build adapter whose `entry` is a plain
 * module-relative path (`@prisma/composer/node`'s). A build adapter whose bootable
 * path isn't module-relative (`@prisma/composer/nextjs`'s standalone output)
 * supplies its own `boot` thunk; the target owns that resolution.
 *
 * `config.service.port` must be concrete — the entry self-listens and never
 * reports an OS-assigned port back. The resolved port is also exposed as
 * `process.env.PORT` before boot, mirroring `run()` — that is the channel an
 * entry reads its port from (ADR-0042 removed `config()`). No `close()`:
 * teardown rides bun-test's per-file process isolation (H3's resolved
 * decision).
 */
export async function bootstrapService<
  D extends Deps,
  P extends Params,
  E extends Expose,
  I extends StandardSchemaV1 | undefined,
>(
  service: RunnableServiceNode<D, P, E, I>,
  config: BootstrapConfig<I>,
  boot?: () => Promise<void>,
): Promise<BootstrappedService> {
  const port = config.service['port'];
  if (typeof port !== 'number') {
    throw new Error(
      'bootstrapService(): config.service.port must be a concrete port number — the booted entry ' +
        'self-listens with no way to report an OS-assigned one back to the caller.',
    );
  }
  const bootEntry = boot ?? (() => importBuiltEntry(service.build));

  Object.assign(process.env, configRows(service, config));
  if (service.inputSchema !== undefined || config.input !== undefined) {
    const row = serializeInput(service, '', config.input);
    if (row !== undefined) process.env[row.key] = row.value;
  }
  process.env['PORT'] = String(port);
  process.env['HOST'] ??= '0.0.0.0';
  await bootEntry();
  return { url: `http://localhost:${port}/`, fetch };
}
