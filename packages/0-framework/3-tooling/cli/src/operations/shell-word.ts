const PLAIN = /^[\w.:+/-]+$/;
const LITERAL_IN_DOUBLE_QUOTES = /^[\p{L}\p{M}\p{N} #'()*+,./:;=?@[\\\]_{}~-]+(?<!\\)$/u;

/**
 * `text` as one word of a command that a person pastes, or undefined when no form means the same
 * in every shell. A command can be pasted on another platform than the one that printed it, so the
 * word has to hold in POSIX shells, PowerShell and `cmd.exe`, which share only double quotes.
 * PowerShell drops those from a word without spaces, and a `.cmd` shim then reads `&`, `|`, `<`, `>`
 * and `^` as its own.
 */
export function shellWord(text: string): string | undefined {
  if (PLAIN.test(text)) return text;
  return LITERAL_IN_DOUBLE_QUOTES.test(text) ? `"${text}"` : undefined;
}
