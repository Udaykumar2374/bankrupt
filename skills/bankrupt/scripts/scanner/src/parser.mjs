// The only module that imports the TypeScript compiler (S1: typescript@6.0.3, pinned).
// Every other module gets `ts` from here, so the move to the TypeScript 7 API is
// contained to this file's exports.
import { existsSync } from "node:fs";
import { join } from "node:path";
import ts from "../../vendor/typescript/lib/typescript.cjs";

export { ts };
export const PARSER = `typescript@${ts.version}`;

const DEFAULTS = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  esModuleInterop: true,
};

// Compiler options from the project's tsconfig.json (or jsconfig.json), so path
// aliases and module resolution match the project. Problems are returned, not thrown.
export function loadCompilerOptions(root) {
  const problems = [];
  let options = { ...DEFAULTS };
  // A posix path: with backslashes, TypeScript 6 fails an assertion on a tsconfig that is not valid JSON.
  const configPath = ["tsconfig.json", "jsconfig.json"].map((f) => join(root, f)).find(existsSync)?.split("\\").join("/");
  if (configPath) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error) {
      problems.push(flatten(read.error.messageText));
    } else {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, configPath);
      // A missing "extends" package or bad option still leaves usable options.
      for (const d of parsed.errors) if (d.code !== 18003) problems.push(flatten(d.messageText));
      options = { ...DEFAULTS, ...parsed.options };
    }
  }
  return {
    options: { ...options, allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, incremental: false, composite: false },
    configFile: configPath ? "tsconfig" : null,
    problems,
  };
}

export function createProgram(rootNames, options) {
  return ts.createProgram({ rootNames, options });
}

const flatten = (m) => ts.flattenDiagnosticMessageText(m, " ");

// 1-based line where a node's first token starts (comments excluded).
export function lineOf(node) {
  const sf = node.getSourceFile();
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export function syntaxErrors(program, sf) {
  return program.getSyntacticDiagnostics(sf).map((d) => ({
    line: d.start === undefined ? 1 : sf.getLineAndCharacterOfPosition(d.start).line + 1,
    message: flatten(d.messageText),
  }));
}

// Resolved file for an import specifier node, or undefined.
export function resolvedModule(program, specNode) {
  const sf = specNode.getSourceFile();
  const viaProgram = program.getResolvedModuleFromModuleSpecifier?.(specNode, sf);
  if (viaProgram?.resolvedModule) return viaProgram.resolvedModule.resolvedFileName;
  const mode = ts.getModeForUsageLocation(sf, specNode, program.getCompilerOptions());
  const r = ts.resolveModuleName(specNode.text, sf.fileName, program.getCompilerOptions(), ts.sys, undefined, undefined, mode);
  return r.resolvedModule?.resolvedFileName;
}

export const isFunctionLike = (n) =>
  !!n &&
  (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n));

export const isLoop = (n) =>
  ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n);

// Peel off syntax that does not change which value an expression denotes.
export function skipOuter(e, { await: throughAwait = true } = {}) {
  for (;;) {
    if (!e) return e;
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) ||
      ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
    else if (throughAwait && ts.isAwaitExpression(e)) e = e.expression;
    else return e;
  }
}

// Visit every node under `node` in source order. Return false from `visit` to skip children.
export function walk(node, visit) {
  const go = (n) => {
    if (visit(n) === false) return;
    ts.forEachChild(n, go);
  };
  ts.forEachChild(node, go);
}

export function enclosingFunction(node) {
  for (let n = node.parent; n; n = n.parent) if (isFunctionLike(n)) return n;
  return null;
}

// The name a function is known by: its own, or the variable or property it is assigned to.
export function functionName(fn) {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  let p = fn.parent;
  while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p))) p = p.parent;
  return p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) ? propName(p.name) : null;
}

export function propName(name) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  return null;
}
