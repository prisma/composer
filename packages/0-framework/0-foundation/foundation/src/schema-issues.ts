/** One issue of a Standard Schema result. */
export interface SchemaIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}

/** The keys from the checked value down to the value the issue is about. */
export function issuePath(issue: SchemaIssue): PropertyKey[] {
  // Array.from, because map() on the path of an ArkType 2 issue adds an element to an empty one.
  return Array.from(issue.path ?? [], (segment) =>
    typeof segment === 'object' ? segment.key : segment,
  );
}

/** A path as code would read it: `smtp.hosts[0]["x-name"]`. */
export function pathText(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, key) => {
    if (typeof key === 'string' && /^[$A-Z_a-z][\w$]*$/.test(key)) {
      return text === '' ? key : `${text}.${key}`;
    }
    return `${text}[${typeof key === 'string' ? JSON.stringify(key) : String(key)}]`;
  }, '');
}

/** What follows a field's name when a message names it: the rest of a longer path, then `must`, the refused value in brackets, or a colon. */
const AFTER_FIELD = /^(?:\.[\w$]+|\[(?:"(?:[^"\\]|\\.)*"|[^\]"]*)\])*(?: must | \(|: )/;

function beginsWithField(message: string, field: string): boolean {
  const text = message.replace(/^value at /, '');
  return text.startsWith(field) && AFTER_FIELD.test(text.slice(field.length));
}

/**
 * The issues as one line. ArkType 2 begins a message with the field it is
 * about, as in `port must be a number`, or with a field inside that one.
 * ArkType 3 and Zod give the field only in the issue's path, so it is put in
 * front of theirs.
 */
export function issuesText(issues: readonly SchemaIssue[]): string {
  return issues
    .map((issue) => {
      const field = pathText(issuePath(issue));
      return field === '' || beginsWithField(issue.message, field)
        ? issue.message
        : `${field}: ${issue.message}`;
    })
    .join('; ');
}
