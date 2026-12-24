const PLAIN_WORD = /^[\w.:@%+/,-]+$/;
const PLAIN_WINDOWS_WORD = /^[\w.:+/\\~-]+$/;

const backslashesBeforeQuoteOrEnd = /(\\*)("|$)/g;

/**
 * `text` as one word of a command that a person pastes. On Windows it is quoted for `cmd.exe` and
 * PowerShell alike, which share only double quotes; `%NAME%` and `$name` still expand there.
 */
export function shellWord(text: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') {
    return PLAIN_WORD.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
  }
  if (PLAIN_WINDOWS_WORD.test(text)) return text;
  const escaped = text.replace(
    backslashesBeforeQuoteOrEnd,
    (_, backslashes: string, quote: string) =>
      `${backslashes}${backslashes}${quote === '' ? '' : '\\"'}`,
  );
  return `"${escaped}"`;
}
