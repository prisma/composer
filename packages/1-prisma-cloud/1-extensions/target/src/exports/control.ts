/**
 * The extension's control-plane entry (ADR-0017) — loaded only by
 * `prisma.config.ts`. Implementation lives in `../control/extension.ts`.
 */

export * from '../control/app.ts';
export * from '../control/extension.ts';
