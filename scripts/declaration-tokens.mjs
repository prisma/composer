import ts from 'typescript';

/**
 * The tokens of a declaration file, taken from a parse so that template
 * literals are read whole. Whitespace and comments are left out, and each
 * string literal is written in one quoting style. A trailing comma or an
 * optional semicolon is still a token. Throws on a syntax error.
 */
export function declarationTokens(text) {
  const { diagnostics } = ts.transpileModule(text, {
    fileName: 'contract.ts',
    reportDiagnostics: true,
  });
  if (diagnostics !== undefined && diagnostics.length > 0) {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostics[0].messageText, '\n'));
  }
  const file = ts.createSourceFile('contract.d.ts', text, ts.ScriptTarget.Latest, true);
  const tokens = [];
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.JSDoc) return;
    const children = node.getChildren(file);
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.EndOfFileToken) return;
      tokens.push(ts.isStringLiteral(node) ? JSON.stringify(node.text) : node.getText(file));
      return;
    }
    for (const child of children) visit(child);
  };
  visit(file);
  return tokens;
}

export function sameTokens(left, right) {
  return left.length === right.length && left.every((token, i) => token === right[i]);
}

export function sameDeclarations(a, b) {
  return sameTokens(declarationTokens(a), declarationTokens(b));
}
