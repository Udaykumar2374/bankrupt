// BK009: a provider key or client in code that ships to the browser. "use client" files run in
// the browser, and so does every project file they import (up to a "use server" file, which the
// client only calls over the network). Next.js inlines NEXT_PUBLIC_ values where client code reads them.
import { ts, walk } from "./parser.mjs";

export function createExposure(cx, values) {
  const { rules, program } = cx;
  const bk = rules.leaks.BK009;
  const directivesOf = (sf) => {
    const out = new Set();
    for (const s of sf.statements) {
      if (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)) out.add(s.expression.text);
      else break;
    }
    return out;
  };

  // file -> null ("use client" itself) or the import line that pulls it into the browser bundle.
  const client = new Map();
  const queue = [];
  for (const sf of cx.sourceFiles) {
    if (directivesOf(sf).has(rules.next.client_directive)) {
      client.set(sf.fileName, null);
      queue.push(sf);
    }
  }
  while (queue.length) {
    const sf = queue.shift();
    for (const st of sf.statements) {
      const spec = (ts.isImportDeclaration(st) && st.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) || (ts.isExportDeclaration(st) && !st.isTypeOnly) ? st.moduleSpecifier : null;
      if (!spec || !ts.isStringLiteral(spec)) continue;
      const where = values.classifySpecifier(spec);
      if (where.kind !== "local" || client.has(where.file)) continue;
      const target = program.getSourceFile(where.file);
      if (!target || !cx.projectFiles.has(target.fileName) || directivesOf(target).has(rules.next.server_directive)) continue;
      client.set(target.fileName, client.get(sf.fileName) ?? st);
      queue.push(target);
    }
  }
  // "direct" for a "use client" file, { via: import declaration } for a file it pulls in, null for server code.
  const clientOf = (sf) => (!client.has(sf.fileName) ? null : client.get(sf.fileName) === null ? "direct" : { via: client.get(sf.fileName) });

  // NEXT_PUBLIC_OPENAI_API_KEY: a public prefix, a provider's name and a secret word, as whole parts of the name.
  const pe = bk.public_env;
  const isPublicKey = (name) => {
    const prefix = pe.prefixes.find((p) => name.startsWith(p));
    if (!prefix) return false;
    const parts = name.slice(prefix.length).split("_");
    const has = (word) => { const w = word.split("_"); return parts.some((_, i) => w.every((x, j) => parts[i + j] === x)); };
    return pe.providers.some(has) && pe.secret_words.some((w) => parts.includes(w)) && !pe.not_secret_words.some((w) => parts.includes(w));
  };
  const envName = (n) => {
    const obj = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) ? n.expression : null;
    if (!obj || !ts.isPropertyAccessExpression(obj) || obj.name.text !== "env" || obj.expression.getText() !== "process") return null;
    if (ts.isPropertyAccessExpression(n)) return n.name.text;
    return ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : null;
  };

  // Lines in one file that put a provider key in the browser: { node, why }.
  function keyLines(sf) {
    const out = [];
    walk(sf, (n) => {
      const name = envName(n);
      if (name && isPublicKey(name)) out.push({ node: n, why: `reads ${name}, a provider key in a NEXT_PUBLIC_ variable: Next.js inlines its value into the browser code that reads it` });
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && bk.browser_flags.includes(n.name.text) && n.initializer.kind === ts.SyntaxKind.TrueKeyword) {
        out.push({ node: n, why: `sets ${n.name.text}: true, which lets the provider's SDK run in a browser with the key` });
      }
    });
    return out;
  }

  return { clientOf, keyLines, directivesOf };
}
