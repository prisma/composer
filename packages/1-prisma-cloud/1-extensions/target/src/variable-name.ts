const VARIABLE_NAME = /^[A-Z][A-Z0-9_]*$/;

const DATABASE_URL_REASON =
  'Prisma Cloud sets and manages DATABASE_URL and DATABASE_URL_POOLED itself. Declare the database your service uses and read its url from that connection.';
const SHELL_REASON =
  'under prisma dev the local target sets PATH and HOME from your shell, so a value on the platform would never be seen locally.';

const DATABASE_NAMES: ReadonlySet<string> = new Set(['DATABASE_URL', 'DATABASE_URL_POOLED']);

const RESERVED_NAMES: ReadonlyMap<string, string> = new Map([
  ['DATABASE_URL', DATABASE_URL_REASON],
  ['DATABASE_URL_POOLED', DATABASE_URL_REASON],
  ['PORT', "boot sets PORT to the service's port."],
  ['PATH', SHELL_REASON],
  ['HOME', SHELL_REASON],
]);

/** Checks that `name` can be a platform variable an app declares. A template database's variable (ADR-0069) may also be DATABASE_URL or DATABASE_URL_POOLED: the preflight refuses to write over the platform's own. */
export function assertVariableName(
  name: string,
  factory: string,
  example: string,
  { templateVariable = false }: { readonly templateVariable?: boolean } = {},
): void {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(
      `${factory}() requires a non-empty platform variable name, for example ${example}.`,
    );
  }
  if (!VARIABLE_NAME.test(name)) {
    throw new Error(
      `${factory} name "${name}" is not a platform variable name: it must be an upper-case letter followed by upper-case letters, digits and underscores, for example API_KEY.`,
    );
  }
  if (name.startsWith('COMPOSER_')) {
    throw new Error(
      `${factory} name "${name}" is reserved: names starting with COMPOSER_ are Composer's own variables on the platform.`,
    );
  }
  if (templateVariable && DATABASE_NAMES.has(name)) return;
  const reason = RESERVED_NAMES.get(name);
  if (reason !== undefined) {
    throw new Error(`${factory} name "${name}" is reserved: ${reason}`);
  }
}
