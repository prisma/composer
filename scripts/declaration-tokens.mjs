import ts from 'typescript';

/**
 * The TypeScript tokens of a declaration file, without whitespace or comments,
 * and with each string literal written in one quoting style. Two files with the
 * same tokens declare the same types, whatever their formatting.
 */
export function declarationTokens(text) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push(
      kind === ts.SyntaxKind.StringLiteral
        ? JSON.stringify(scanner.getTokenValue())
        : scanner.getTokenText(),
    );
  }
  return tokens;
}

export function sameDeclarations(a, b) {
  const left = declarationTokens(a);
  const right = declarationTokens(b);
  return left.length === right.length && left.every((token, i) => token === right[i]);
}
