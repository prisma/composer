import { composerKey } from '@internal/input-document';

/** The project variable a `simpleConfig()` Service writes its URL to. Read structurally, as `listens` is: the node may come from another bundle of this package. */
export function urlVariableOf(node: unknown): string | undefined {
  return typeof node === 'object' &&
    node !== null &&
    'urlVariable' in node &&
    typeof node.urlVariable === 'string'
    ? node.urlVariable
    : undefined;
}

/**
 * The row that records that Composer wrote a service's URL variable. The URL variable has a name
 * the user could give their own variable, so the deploy preflight reads this row to tell
 * Composer's from the user's.
 */
export const urlVariableMarkerKey = (address: string): string =>
  composerKey(address, 'URL_VARIABLE');
