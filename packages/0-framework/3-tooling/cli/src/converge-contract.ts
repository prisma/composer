/**
 * The version of the shapes the `prisma` host and the app's
 * `@prisma/composer` pass each other through `internal/converge`:
 * `LowerOptions`, `ConvergeRequest`, `ConvergeOutcome`, `ConvergeEvent`,
 * `DeploymentResult`, and the functions the entry exports (`lower`,
 * `convergeInProcess`, `localTargetProviders`, `devState`). Bump it only
 * when one of them changes in a way the other side cannot read or cannot
 * safely ignore;
 * `converge-contract.test-d.ts` fails on any change to the shapes. Imports
 * nothing, so a host can read it before loading the converge.
 */
export const CONVERGE_CONTRACT = 3;
