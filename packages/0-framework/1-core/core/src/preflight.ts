/** What an extension's deploy or dev preflight hands its own lowering, and what a deploy preflight found. */

/** A string only this extension reads back, or `undefined` when it has nothing to carry. Metadata only, never a secret value. */
export type PreflightPayload = string | undefined;

/** A variable that a file of a service's build output sets, when assembly left the file out of the bundle. Its name and the file's name, never its value. */
export interface LeftOutVariable {
  readonly name: string;
  /** The name of the file, such as `.env`. */
  readonly file: string;
}

/** Where a platform variable is named: a service's input field, a resource no service reads, or a file left out of a service's bundle. */
export type PlatformVariableReader =
  | { readonly kind: 'field'; readonly service: string; readonly path: string }
  | { readonly kind: 'unread'; readonly node: string }
  | { readonly kind: 'left-out-file'; readonly service: string; readonly file: string };

/** A platform variable with no value that nothing requires, with its readers and the commands that set it. */
export interface UnsetPlatformVariable {
  readonly name: string;
  readonly readers: readonly PlatformVariableReader[];
  /** Shell commands that each set it, in the order to offer them. Empty when the target offers none. */
  readonly commands: readonly string[];
  /** What to do about it, in a sentence or two, when a command alone would not say. */
  readonly advice?: string;
}

/** What a deploy preflight found that does not stop the deploy. Names and readers only, never a value. */
export interface PreflightFindings {
  readonly unset: readonly UnsetPlatformVariable[];
}

/** One reader as the deploy prints it, for example `read by service "shop.email", field "apiKey"`. */
export function platformVariableReaderText(reader: PlatformVariableReader): string {
  switch (reader.kind) {
    case 'field':
      return `read by service "${reader.service}", field "${reader.path === '' ? '(root)' : reader.path}"`;
    case 'unread':
      return `named by resource "${reader.node}", read by no service`;
    case 'left-out-file':
      return `set in "${reader.file}" of service "${reader.service}", which the deploy does not upload`;
  }
}
