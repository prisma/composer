/**
 * A deployment's `app` prop, ordered after the outputs the caller passes. The edges ride `app`
 * because the provider treats an unresolved `app` as unchanged, while an unresolved artifact prop
 * would skip the artifact comparison.
 */

import * as Output from 'alchemy/Output';

export const appAfter = (
  app: Output.Output<string>,
  waits: readonly Output.Output<unknown>[],
): Output.Output<string> =>
  waits.length === 0
    ? app
    : // The app id is inside the combined expression as well as returned from
      // it: Alchemy's dependency walker looks only at what an expression is
      // built FROM, never inside the function, so an app referenced only by
      // the closure would leave the deployment with no edge to its own app.
      Output.flatMap(Output.all(app, ...waits), () => app);
