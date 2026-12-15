// Where a value comes from, traced through the code with the type checker.
//
// origin(expr) gives a chain: a root (an import, a global, a parameter or a local
// declaration) and the steps applied to it (new, call, .prop, argN, paramN). Rules
// match chains (rules/README.md). Nothing here looks at source text.
import { builtinModules } from "node:module";
import { isFunctionLike, propName, resolvedModule, skipOuter, ts, walk } from "./parser.mjs";

const BUILTINS = new Set(builtinModules);
const isBuiltin = (spec) => spec.startsWith("node:") || BUILTINS.has(spec) || BUILTINS.has(spec.split("/")[0]);

export const packageOf = (spec) => {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};

export function packageFromPath(fileName) {
  const i = fileName.lastIndexOf("/node_modules/");
  if (i < 0) return null;
  const parts = fileName.slice(i + "/node_modules/".length).split("/");
  const name = parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  return name.startsWith("@types/") ? name.slice("@types/".length).replace("__", "/") : name;
}

export function createValues(cx) {
  const { checker, program } = cx;
  const memo = new Map();
  const returnMemo = new Map();
  const moduleMemo = new Map();

  const isProjectNode = (n) => !!n && cx.projectFiles.has(n.getSourceFile().fileName);

  // How an import specifier resolves: a project file, an installed package, a missing
  // package, or a missing local file.
  function classifySpecifier(specNode) {
    if (moduleMemo.has(specNode)) return moduleMemo.get(specNode);
    const spec = specNode.text;
    let r;
    if (isBuiltin(spec)) r = { kind: "builtin", module: spec };
    else {
      const file = resolvedModule(program, specNode);
      if (file && cx.projectFiles.has(file)) r = { kind: "local", module: spec, file };
      else if (file) r = { kind: "package", module: spec, package: packageOf(spec) };
      else if (spec.startsWith(".") || spec.startsWith("/") || cx.isPathAlias(spec)) r = { kind: "unresolved-local", module: spec };
      else r = { kind: "missing-package", module: spec, package: packageOf(spec) };
    }
    moduleMemo.set(specNode, r);
    return r;
  }

  const symbolOf = (node) => {
    try {
      if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
        return checker.getShorthandAssignmentValueSymbol(node.parent);
      }
      return checker.getSymbolAtLocation(node);
    } catch {
      return undefined;
    }
  };

  function specifierOf(decl) {
    // CommonJS in JS files: a variable (or destructuring) set from require of "m" is an alias too.
    let holder = decl;
    while (holder && (ts.isBindingElement(holder) || ts.isObjectBindingPattern(holder) || ts.isArrayBindingPattern(holder))) holder = holder.parent;
    if (holder && ts.isVariableDeclaration(holder) && holder.initializer) {
      const init = skipOuter(holder.initializer, { await: false });
      const spec = ts.isCallExpression(init) ? requireSpecifier(init) : null;
      if (spec) return spec;
    }
    for (let n = decl; n; n = n.parent) {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) return n.moduleSpecifier;
      if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) return n.moduleReference.expression;
    }
    return null;
  }

  const importedName = (decl) => {
    if (ts.isImportSpecifier(decl) || ts.isExportSpecifier(decl)) return (decl.propertyName ?? decl.name).text;
    if (ts.isImportClause(decl)) return "default";
    if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent) && ts.isVariableDeclaration(decl.parent.parent)) {
      return propName(decl.propertyName ?? decl.name) ?? "*";
    }
    return "*"; // namespace import, import-equals, CommonJS require
  };

  // Follow import/export aliases. Stops at the first import from outside the project.
  function resolveAlias(sym, depth = 0) {
    if (!sym || depth > 20) return { sym };
    if (!(sym.flags & ts.SymbolFlags.Alias)) return { sym };
    const decl = sym.declarations?.[0];
    if (decl && ts.isExportAssignment(decl)) return { expr: decl.expression };
    const spec = decl && specifierOf(decl);
    if (spec && !(ts.isExportSpecifier(decl) && !decl.parent.parent.moduleSpecifier)) {
      const where = classifySpecifier(spec);
      if (where.kind !== "local") {
        if (where.kind === "unresolved-local") return { unresolved: where.module };
        return { external: { module: where.module, name: importedName(decl), missing: where.kind === "missing-package" } };
      }
    }
    let next;
    try {
      next = checker.getImmediateAliasedSymbol(sym);
    } catch {
      next = undefined;
    }
    if (!next || next === sym) return { sym: undefined };
    return resolveAlias(next, depth + 1);
  }

  // ---------- chains ----------

  const importChain = (module, name, missing = false) => normalize({ root: { kind: "import", module, name, missing }, steps: [] });

  function normalize(chain) {
    const { root, steps } = chain;
    if (root?.kind === "import" && root.name === "*" && steps[0]?.kind === "prop") {
      return normalize({ ...chain, root: { ...root, name: steps[0].name }, steps: steps.slice(1) });
    }
    return chain;
  }
  const append = (base, ...steps) => (base ? normalize({ ...base, steps: [...base.steps, ...steps] }) : null);

  function origin(expr) {
    const e = skipOuter(expr);
    if (!e) return null;
    if (memo.has(e)) return memo.get(e);
    memo.set(e, null); // cycle guard
    let r = null;
    try {
      r = compute(e);
    } catch {
      r = null;
    }
    memo.set(e, r);
    return r;
  }

  function compute(e) {
    if (ts.isIdentifier(e)) {
      if (e.text === "undefined") return null;
      const sym = symbolOf(e);
      if (!sym) return { root: { kind: "global", name: e.text }, steps: [] };
      return fromSymbol(sym);
    }
    if (ts.isPropertyAccessExpression(e) || (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression))) {
      const name = ts.isPropertyAccessExpression(e) ? e.name.text : e.argumentExpression.text;
      if (ts.isPropertyAccessExpression(e)) {
        const viaMember = memberOrigin(symbolOf(e.name));
        if (viaMember) return viaMember;
      }
      return append(origin(e.expression), { kind: "prop", name });
    }
    if (ts.isCallExpression(e)) {
      const spec = requireSpecifier(e);
      if (spec) {
        const where = classifySpecifier(spec);
        if (where.kind === "local" || where.kind === "unresolved-local") return null;
        return importChain(where.module, "*", where.kind === "missing-package");
      }
      const fn = resolveFunction(e.expression);
      if (fn) {
        const r = returnOrigin(fn);
        if (r) return r;
      }
      return append(origin(e.expression), { kind: "call", node: e });
    }
    if (ts.isNewExpression(e)) return append(origin(e.expression), { kind: "new", node: e });
    if (ts.isConditionalExpression(e)) return origin(e.whenTrue) ?? origin(e.whenFalse);
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
      return origin(e.left) ?? origin(e.right);
    }
    return null;
  }

  // ---------- members: fields, this.x = ... and getters ----------

  // Expressions a member's value comes from: an initializer, a getter's returns, or each
  // `this.x = ...` in its class. Members inherited through a computed base are not seen.
  function memberExprs(sym) {
    const out = [];
    for (const d of sym?.declarations ?? []) {
      if (!isProjectNode(d)) continue;
      if ((ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && d.initializer && !isFunctionLike(d.initializer)) out.push(d.initializer);
      if (ts.isGetAccessorDeclaration(d) && d.body) out.push(...returnsOf(d).map((r) => r.expression));
      const cls = ts.isPropertyDeclaration(d) || ts.isBinaryExpression(d) ? classOf(d) : null;
      if (cls) out.push(...thisAssignments(cls, sym));
    }
    return [...new Set(out)];
  }

  function classOf(n) {
    for (let p = n.parent; p; p = p.parent) if (ts.isClassLike(p)) return p;
    return null;
  }

  function thisAssignments(cls, sym) {
    const out = [];
    walk(cls, (n) => {
      if (n !== cls && ts.isClassLike(n)) return false;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) &&
        n.left.expression.kind === ts.SyntaxKind.ThisKeyword && n.left.name.text === sym.name && symbolOf(n.left.name) === sym) out.push(n.right);
    });
    return out;
  }

  // One value for the member: every assignment that can be traced agrees (null resets ignored).
  function memberOrigin(sym) {
    let found = null;
    for (const x of memberExprs(sym)) {
      const o = origin(x);
      if (!o) continue;
      if (found && !sameChain(found, o)) return null;
      found ??= o;
    }
    return found;
  }

  // A require call or dynamic import with a literal specifier.
  function requireSpecifier(call) {
    const arg = call.arguments[0];
    if (!arg || !ts.isStringLiteralLike(arg)) return null;
    if (call.expression.kind === ts.SyntaxKind.ImportKeyword) return arg;
    // The global require, or the one @types/node declares; not a project function of that name.
    const isRequire = ts.isIdentifier(call.expression) && call.expression.text === "require";
    return isRequire && !isProjectNode(symbolOf(call.expression)?.valueDeclaration) ? arg : null;
  }

  function fromSymbol(symIn) {
    const a = resolveAlias(symIn);
    if (a.external) return importChain(a.external.module, a.external.name, a.external.missing);
    if (a.unresolved) return null;
    if (a.expr) return origin(a.expr);
    const sym = a.sym;
    if (!sym) return null;
    const decl = sym.valueDeclaration ?? sym.declarations?.[0];
    if (!decl) return { root: { kind: "global", name: sym.name }, steps: [] };
    // In JS, `process.env.X = 1` on an undeclared global declares it there (an Identifier): still the global.
    if (!isProjectNode(decl) || ts.isIdentifier(decl)) return { root: { kind: "global", name: sym.name }, steps: [] };
    if (ts.isVariableDeclaration(decl)) return ts.isIdentifier(decl.name) && decl.initializer ? origin(decl.initializer) : null;
    if (ts.isBindingElement(decl)) return bindingOrigin(decl);
    if (ts.isParameter(decl)) return paramOrigin(decl);
    if (ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) return decl.initializer ? origin(decl.initializer) : null;
    if (ts.isShorthandPropertyAssignment(decl)) return fromSymbol(checker.getShorthandAssignmentValueSymbol(decl));
    if (ts.isExportAssignment(decl)) return origin(decl.expression);
    if (ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl) || ts.isMethodDeclaration(decl)) {
      return { root: { kind: "local", decl }, steps: [] };
    }
    return null;
  }

  function bindingOrigin(be) {
    const steps = [];
    let node = be;
    for (;;) {
      const pattern = node.parent;
      if (ts.isObjectBindingPattern(pattern)) {
        const key = node.propertyName ? propName(node.propertyName) : ts.isIdentifier(node.name) ? node.name.text : null;
        if (key === null) return null;
        steps.unshift({ kind: "prop", name: key });
      } else {
        steps.unshift({ kind: "prop", name: String(pattern.elements.indexOf(node)) });
      }
      const holder = pattern.parent;
      if (ts.isBindingElement(holder)) node = holder;
      else if (ts.isVariableDeclaration(holder)) return holder.initializer ? append(origin(holder.initializer), ...steps) : null;
      else if (ts.isParameter(holder)) {
        const o = append(paramOrigin(holder), ...steps);
        // ({ bot }: { bot: Chat }): the member's declared type, as for a typed parameter
        if (o?.root.kind === "param" && steps.length === 1 && holder.type && ts.isTypeLiteralNode(holder.type)) {
          const m = holder.type.members.find((x) => ts.isPropertySignature(x) && x.name && propName(x.name) === steps[0].name);
          const t = typeImport(m?.type);
          if (t) return t;
        }
        return o;
      }
      else return null;
    }
  }

  function paramOrigin(p) {
    const fn = p.parent;
    const index = fn.parameters.indexOf(p);
    let arg = fn;
    let parent = fn.parent;
    while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent))) {
      arg = parent;
      parent = parent.parent;
    }
    if (parent && (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(arg)) {
      const base = origin(parent.expression);
      if (base) return append(base, { kind: "arg", index: parent.arguments.indexOf(arg) }, { kind: "param", index });
    }
    // function chatEndpoints(router) { ... } called as chatEndpoints(apiRouter)
    const viaCallers = callerArgOrigin(fn, index);
    if (viaCallers) return viaCallers;
    return typeImport(p.type) ?? { root: { kind: "param", decl: p, index, fn }, steps: [] };
  }

  // A value declared with an imported type (`bot: Chat`): an instance of that import.
  function typeImport(type) {
    if (!type || !ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return null;
    const t = fromSymbol(symbolOf(type.typeName));
    return t && t.root.kind === "import" ? append(t, { kind: "new", node: null }) : null;
  }

  // The argument every call of `fn` passes at `index`, when they all agree.
  function callerArgOrigin(fn, index) {
    let found = null;
    for (const c of callersOf(fn)) {
      const a = c.arguments[index];
      const o = a && !ts.isSpreadElement(a) ? origin(a) : null;
      if (!o || (found && !sameChain(found, o))) return null;
      found ??= o;
    }
    return found;
  }

  let callers = null; // fn -> calls of it, built once over the project
  function callersOf(fn) {
    if (!callers) {
      callers = new Map();
      for (const sf of cx.sourceFiles) {
        walk(sf, (n) => {
          if (!ts.isCallExpression(n)) return;
          const f = resolveFunction(n.expression);
          if (!f) return;
          if (!callers.has(f)) callers.set(f, []);
          callers.get(f).push(n);
        });
      }
    }
    return callers.get(fn) ?? [];
  }

  const sameChain = (a, b) =>
    a.root.kind === b.root.kind && a.root.module === b.root.module && a.root.name === b.root.name && a.root.decl === b.root.decl &&
    a.steps.length === b.steps.length &&
    a.steps.every((s, i) => s.kind === b.steps[i].kind && s.name === b.steps[i].name && s.index === b.steps[i].index && s.node === b.steps[i].node);

  function returnOrigin(fn) {
    if (returnMemo.has(fn)) return returnMemo.get(fn);
    returnMemo.set(fn, null);
    let r = null;
    if (fn.body && !ts.isBlock(fn.body)) r = origin(fn.body);
    else for (const ret of returnsOf(fn)) if ((r = origin(ret.expression))) break;
    returnMemo.set(fn, r);
    return r;
  }

  // Local function a callee refers to, or null.
  function resolveFunction(calleeExpr) {
    const e = skipOuter(calleeExpr, { await: false });
    if (!e) return null;
    const target = ts.isPropertyAccessExpression(e) ? e.name : e;
    if (!ts.isIdentifier(target) && !ts.isPrivateIdentifier(target)) return null;
    return functionOfSymbol(symbolOf(target), 0);
  }

  function functionOfSymbol(sym, depth) {
    if (!sym || depth > 10) return null;
    const a = resolveAlias(sym);
    if (a.expr) return functionOfExpr(a.expr, depth + 1);
    if (!a.sym) return null;
    // Overloads: the declaration with a body is the implementation.
    const decl = a.sym.declarations?.find((d) => (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && d.body) ?? a.sym.valueDeclaration ?? a.sym.declarations?.[0];
    if (!decl || !isProjectNode(decl)) return null;
    if ((ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) && decl.body) return decl;
    if ((ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) && decl.initializer) {
      return functionOfExpr(decl.initializer, depth + 1);
    }
    if (ts.isShorthandPropertyAssignment(decl)) return functionOfSymbol(checker.getShorthandAssignmentValueSymbol(decl), depth + 1);
    return null;
  }

  // ---------- implementations of an interface or base class method ----------
  // s.ask() on a value typed by an interface or a base class may run any class that implements
  // or extends it: their own method of that name. Only classes the project constructs (new X(),
  // or new of a subclass) count, so a dead implementation is not linked.
  // shortcut: an object literal typed as the interface is not an implementation here.
  const realSym = (s) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  let heirs = null; // class or interface declaration -> classes and interfaces that extend or implement it
  let built = null; // class declarations named in a new expression
  const declOf = (expr) => realSym(symbolOf(expr))?.declarations?.find((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d));
  function indexTypes() {
    heirs = new Map();
    built = new Set();
    for (const sf of cx.sourceFiles) walk(sf, (n) => {
      if ((ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)) && n.heritageClauses) {
        for (const t of n.heritageClauses.flatMap((h) => h.types)) {
          const d = declOf(t.expression);
          if (d && isProjectNode(d)) heirs.set(d, [...(heirs.get(d) ?? []), n]);
        }
      }
      if (ts.isNewExpression(n)) {
        const d = declOf(n.expression);
        if (d && ts.isClassDeclaration(d)) built.add(d);
      }
    });
  }
  const below = (decl, seen = new Set()) => {
    for (const h of heirs.get(decl) ?? []) if (!seen.has(h)) { seen.add(h); below(h, seen); }
    return seen;
  };
  const implMemo = new Map();
  function implementations(calleeExpr) {
    const e = skipOuter(calleeExpr, { await: false });
    if (!ts.isPropertyAccessExpression(e)) return [];
    const sym = realSym(symbolOf(e.name));
    const member = sym?.declarations?.find((d) => (ts.isMethodSignature(d) || ts.isMethodDeclaration(d) || ts.isPropertySignature(d)) && isProjectNode(d));
    const owner = member?.parent;
    if (!owner || !(ts.isInterfaceDeclaration(owner) || ts.isClassDeclaration(owner))) return [];
    if (implMemo.has(member)) return implMemo.get(member);
    if (!heirs) indexTypes();
    const out = [];
    for (const cls of below(owner)) {
      if (!ts.isClassDeclaration(cls) || !(built.has(cls) || [...below(cls)].some((c) => built.has(c)))) continue;
      const m = cls.members.find((x) => x.name && propName(x.name) === sym.name && ts.isMethodDeclaration(x) && x.body);
      if (m) out.push(m);
    }
    implMemo.set(member, out);
    return out;
  }

  function functionOfExpr(expr, depth) {
    const e = skipOuter(expr, { await: false });
    if (isFunctionLike(e)) return e;
    if (ts.isIdentifier(e)) return functionOfSymbol(symbolOf(e), depth + 1);
    // cache(fn): a wrapper that returns the function it is given (rules/guards/review.json transparent_wrappers).
    if (ts.isCallExpression(e) && e.arguments[0] && depth < 10 && matchAny(origin(e.expression), cx.rules.review.transparentWrappers)) return functionOfExpr(e.arguments[0], depth + 1);
    return null;
  }

  // Type-based root, available only when the package's declarations are installed.
  function typeRoot(expr) {
    let t;
    try {
      t = checker.getTypeAtLocation(expr);
    } catch {
      return null;
    }
    if (!t || t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return null;
    const sym = t.getSymbol() ?? t.aliasSymbol;
    const decl = sym?.declarations?.[0];
    if (!decl) return null;
    const pkg = packageFromPath(decl.getSourceFile().fileName);
    if (!pkg) return null;
    return { root: { kind: "import", module: pkg, name: sym.name, viaType: true }, steps: [{ kind: "new", node: null }] };
  }

  // ---------- constants and object literals ----------

  function constInitializer(id) {
    const a = resolveAlias(symbolOf(id));
    if (a.expr) return a.expr;
    const decl = a.sym?.valueDeclaration;
    if (decl && isProjectNode(decl) && ts.isVariableDeclaration(decl) && decl.initializer && !reassigned(decl)) return decl.initializer;
    return null;
  }

  // let opts = { max_tokens: 200 }; opts = { max_tokens: n }: a let or var assigned again is not its first value.
  const assignedMemo = new Map();
  function reassigned(decl) {
    if (decl.parent.flags & ts.NodeFlags.Const || !ts.isIdentifier(decl.name)) return false;
    if (assignedMemo.has(decl)) return assignedMemo.get(decl);
    const sym = symbolOf(decl.name);
    const same = (x) => ts.isIdentifier(skipOuter(x, { await: false })) && skipOuter(x, { await: false }).text === decl.name.text && symbolOf(skipOuter(x, { await: false })) === sym;
    const K = ts.SyntaxKind;
    let hit = false;
    const go = (n) => {
      if (hit) return;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment && same(n.left)) hit = true;
      else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [K.PlusPlusToken, K.MinusMinusToken].includes(n.operator) && same(n.operand)) hit = true;
      else ts.forEachChild(n, go);
    };
    go(decl.getSourceFile());
    assignedMemo.set(decl, hit);
    return hit;
  }

  function constValue(expr, depth = 0) {
    const e = skipOuter(expr, { await: false });
    if (!e || depth > 20) return undefined;
    if (ts.isNumericLiteral(e)) return Number(e.text.replaceAll("_", ""));
    if (ts.isStringLiteralLike(e)) return e.text;
    if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isPrefixUnaryExpression(e)) {
      const v = constValue(e.operand, depth + 1);
      if (typeof v !== "number") return undefined;
      if (e.operator === ts.SyntaxKind.MinusToken) return -v;
      if (e.operator === ts.SyntaxKind.PlusToken) return v;
      return undefined;
    }
    if (ts.isBinaryExpression(e)) {
      const l = constValue(e.left, depth + 1);
      const r = constValue(e.right, depth + 1);
      if (l === undefined || r === undefined) return undefined;
      switch (e.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken: return typeof l === typeof r && (typeof l === "number" || typeof l === "string") ? l + r : undefined;
        case ts.SyntaxKind.MinusToken: return typeof l === "number" && typeof r === "number" ? l - r : undefined;
        case ts.SyntaxKind.AsteriskToken: return typeof l === "number" && typeof r === "number" ? l * r : undefined;
        case ts.SyntaxKind.SlashToken: return typeof l === "number" && typeof r === "number" && r !== 0 ? l / r : undefined;
        default: return undefined;
      }
    }
    if (ts.isTemplateExpression(e)) {
      let s = e.head.text;
      for (const span of e.templateSpans) {
        const v = constValue(span.expression, depth + 1);
        if (v === undefined) return undefined;
        s += String(v) + span.literal.text;
      }
      return s;
    }
    if (ts.isIdentifier(e)) {
      const a = resolveAlias(symbolOf(e));
      const decl = a.sym?.valueDeclaration;
      if (a.expr) return constValue(a.expr, depth + 1);
      if (decl && isProjectNode(decl) && ts.isVariableDeclaration(decl) && decl.initializer && decl.parent.flags & ts.NodeFlags.Const) {
        return constValue(decl.initializer, depth + 1);
      }
      return undefined;
    }
    if (ts.isPropertyAccessExpression(e)) {
      const p = resolveObject(e.expression, depth + 1)?.props.get(e.name.text);
      if (p) return constValue(p.value, depth + 1);
      const vals = [...new Set(memberExprs(symbolOf(e.name)).map((x) => constValue(x, depth + 1)))];
      return vals.length === 1 ? vals[0] : undefined;
    }
    return undefined;
  }

  // Every number a value can take, read from constants only: a literal, a const, a conditional,
  // or rows of a const table (CAPS[plan].maxOut reads every row; CAPS["basic"] reads its own).
  // null when any part is not constant: a let, a row computed at run time, a key not in the table.
  // shortcut: a const table changed later in the code (CAPS.pro = x) is read as declared.
  function constNumbers(expr, depth = 0) {
    const e = skipOuter(expr, { await: false });
    if (!e || depth > 20) return null;
    if (ts.isConditionalExpression(e)) {
      const [a, b] = [constNumbers(e.whenTrue, depth + 1), constNumbers(e.whenFalse, depth + 1)];
      return a && b ? [...a, ...b] : null;
    }
    const rows = (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) && rowsOf(constObjects(e.expression, depth + 1), e, depth);
    if (rows) {
      const out = rows.map((r) => constNumbers(r.value, depth + 1));
      if (out.every(Boolean)) return out.flat();
      return null;
    }
    const v = constValue(e, depth + 1);
    return typeof v === "number" ? [v] : null;
  }
  // The rows `access` reads from each object: one by a constant key, every row by a key set at run time.
  function rowsOf(objs, access, depth) {
    if (!objs) return null;
    const key = ts.isPropertyAccessExpression(access) ? access.name.text : constValue(access.argumentExpression, depth + 1);
    if (typeof key !== "string" && typeof key !== "number") {
      const all = objs.flatMap((o) => [...o.props.values()]);
      return all.length ? all : null;
    }
    const rows = objs.map((o) => o.props.get(String(key)));
    return rows.every(Boolean) ? rows : null;
  }
  // The object literals a value can be, when all of it is constant: held by a const, or rows of one.
  function constObjects(expr, depth) {
    const e = skipOuter(expr, { await: false });
    if (!e || depth > 20) return null;
    if (ts.isIdentifier(e)) {
      const a = resolveAlias(symbolOf(e));
      if (a.expr) return constObjects(a.expr, depth + 1);
      const decl = a.sym?.valueDeclaration;
      const isConst = decl && isProjectNode(decl) && ts.isVariableDeclaration(decl) && decl.initializer && decl.parent.flags & ts.NodeFlags.Const;
      return isConst ? constObjects(decl.initializer, depth + 1) : null;
    }
    if (ts.isObjectLiteralExpression(e)) {
      const o = resolveObject(e, depth + 1);
      return o && !o.unknown && !o.forks ? [o] : null;
    }
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const out = rowsOf(constObjects(e.expression, depth + 1), e, depth)?.map((r) => constObjects(r.value, depth + 1));
      return out?.length && out.every(Boolean) ? out.flat() : null;
    }
    return null;
  }
  // Tables a value reads from: project variables named in it whose value is an object or array
  // literal, with their first and last lines. For review when the value is not constant.
  function tablesIn(expr) {
    const out = new Map();
    const go = (n) => {
      if (ts.isPropertyAccessExpression(n)) return go(n.expression); // n.name is a property, not a variable
      if (ts.isIdentifier(n)) {
        const decl = resolveAlias(symbolOf(n)).sym?.valueDeclaration;
        const init = decl && ts.isVariableDeclaration(decl) && isProjectNode(decl) && decl.initializer && skipOuter(decl.initializer, { await: false });
        if (init && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init))) out.set(decl, decl);
        return;
      }
      ts.forEachChild(n, go);
    };
    go(expr);
    return [...out.values()].map((decl) => {
      const sf = decl.getSourceFile();
      const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
      return { node: decl, name: decl.name.getText(), first: line(decl.getStart()), last: line(decl.getEnd()) };
    });
  }

  // { props: Map(name -> { value, node }), unknown, node } for an object literal,
  // following identifiers and spreads. `unknown` means part of it could not be seen.
  function resolveObject(expr, depth = 0) {
    const e = skipOuter(expr, { await: false });
    if (!e || depth > 20) return null;
    if (ts.isObjectLiteralExpression(e)) {
      const props = new Map();
      const seq = []; // props in source order, and [a, b] for each conditional spread
      let unknown = false;
      // { max_tokens: 200, ...body }: a spread the scanner cannot read may replace any setting before it.
      const overridable = () => {
        for (const v of props.values()) v.overridable = true;
      };
      for (const p of e.properties) {
        if (ts.isSpreadAssignment(p)) {
          const fork = forkOf(p.expression, depth + 1);
          if (fork) {
            if (fork.some((o) => o.unknown)) overridable();
            for (const o of fork) for (const [k, v] of o.props) if (!props.has(k)) props.set(k, v);
            unknown ||= fork.some((o) => o.unknown);
            seq.push(fork);
            continue;
          }
          const inner = resolveObject(p.expression, depth + 1);
          if (!inner || inner.unknown) overridable();
          if (!inner) unknown = true;
          else {
            for (const [k, v] of inner.props) props.set(k, v);
            unknown ||= inner.unknown;
            seq.push(inner.forks ? [inner] : new Map(inner.props));
          }
          continue;
        }
        const name = propName(p.name);
        if (name === null) {
          unknown = true;
          continue;
        }
        const v = ts.isPropertyAssignment(p) ? { value: p.initializer, node: p } : ts.isShorthandPropertyAssignment(p) ? { value: p.name, node: p } : { value: p, node: p };
        props.set(name, v);
        seq.push(new Map([[name, v]]));
      }
      const forks = seq.some(Array.isArray);
      return forks ? { props, unknown, node: e, forks, seq } : { props, unknown, node: e };
    }
    if (ts.isIdentifier(e)) {
      const init = constInitializer(e);
      return init ? resolveObject(init, depth + 1) : null;
    }
    if (ts.isPropertyAccessExpression(e)) {
      const p = resolveObject(e.expression, depth + 1)?.props.get(e.name.text);
      return p ? resolveObject(p.value, depth + 1) : null;
    }
    return null;
  }

  // ...(cond ? { a } : { b }) and ...(cond && { a }) -> both objects, or null.
  function forkOf(expr, depth) {
    const e = skipOuter(expr, { await: false });
    const empty = { props: new Map(), unknown: false, node: e };
    let alts = null;
    if (ts.isConditionalExpression(e)) alts = [e.whenTrue, e.whenFalse];
    else if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) alts = [e.right, null];
    if (!alts) return null;
    const objs = alts.map((a) => {
      const x = a && skipOuter(a, { await: false });
      if (!x || x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(x) && x.text === "undefined")) return empty;
      return resolveObject(x, depth);
    });
    return objs.every(Boolean) ? objs : null;
  }

  // Each way an object with conditional spreads can turn out (at most 16).
  function variants(obj) {
    if (!obj?.forks) return [obj];
    let out = [new Map()];
    for (const part of obj.seq) {
      if (!Array.isArray(part)) out.forEach((m) => part.forEach((v, k) => m.set(k, v)));
      else out = out.flatMap((m) => part.flatMap((o) => variants(o).map((vo) => new Map([...m, ...vo.props])))).slice(0, 16);
    }
    return out.map((props) => ({ props, unknown: obj.unknown, node: obj.node }));
  }

  // Can this value be undefined? An optional property, parameter or ?. chain with no default.
  function mayBeUndefined(expr, depth = 0) {
    const e = skipOuter(expr, { await: false });
    if (!e || depth > 10) return false;
    if (ts.isIdentifier(e) && e.text === "undefined") return true;
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return mayBeUndefined(e.right, depth + 1);
    if (ts.isConditionalExpression(e)) return mayBeUndefined(e.whenTrue, depth + 1) || mayBeUndefined(e.whenFalse, depth + 1);
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      for (let x = e; ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x); x = skipOuter(x.expression, { await: false })) if (x.questionDotToken) return true;
    }
    const target = ts.isPropertyAccessExpression(e) ? e.name : ts.isIdentifier(e) ? e : null;
    const sym = target && resolveAlias(symbolOf(target)).sym;
    return (sym?.declarations ?? []).some((d) => (ts.isPropertySignature(d) || ts.isPropertyDeclaration(d) || ts.isParameter(d)) && !!d.questionToken && !d.initializer);
  }

  // Look up a dotted settings path in a list of settings objects (first wins).
  // -> { status: "found", value, node } | { status: "absent" } | { status: "unknown" }
  function getSetting(objects, path) {
    let unknown = false;
    for (const obj of objects) {
      if (!obj) {
        unknown = true;
        continue;
      }
      let cur = obj;
      const segs = path.split(".");
      for (let i = 0; i < segs.length; i++) {
        const hit = cur.props.get(segs[i]);
        if (!hit) {
          if (cur.unknown) unknown = true;
          break;
        }
        if (hit.overridable) return { status: "unknown" };
        if (i === segs.length - 1) return { status: "found", value: hit.value, node: hit.node };
        const next = resolveObject(hit.value);
        if (!next) {
          unknown = true;
          break;
        }
        cur = next;
      }
    }
    return { status: unknown ? "unknown" : "absent" };
  }

  // Follow identifiers to the expression that defines them.
  function definingExpr(expr, depth = 0) {
    const e = skipOuter(expr, { await: false });
    if (!e || depth > 20) return e;
    if (ts.isIdentifier(e)) {
      const init = constInitializer(e);
      return init ? definingExpr(init, depth + 1) : e;
    }
    if (ts.isPropertyAccessExpression(e)) {
      const p = resolveObject(e.expression)?.props.get(e.name.text);
      return p ? definingExpr(p.value, depth + 1) : e;
    }
    return e;
  }

  return {
    origin, append, typeRoot, resolveFunction, implementations, functionOfExpr: (e) => functionOfExpr(e, 0), symbolOf, resolveAlias,
    constValue, constNumbers, tablesIn, resolveObject, getSetting, definingExpr, isProjectNode, classifySpecifier, returnsOf, memberExprs, variants, mayBeUndefined,
  };
}

// Return statements of a function, not of functions nested in it.
export function returnsOf(fn) {
  const out = [];
  const go = (n) => {
    if (n !== fn && isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n);
    ts.forEachChild(n, go);
  };
  if (fn.body) go(fn.body);
  return out;
}

// ---------- pattern matching ----------

export function matchChain(chain, pattern) {
  if (!chain) return false;
  // "global#Date" matches the built-in Date; any other module matches an import of it.
  const rootKindOk = pattern.module === "global" ? chain.root?.kind === "global" : chain.root?.kind === "import" && chain.root.module === pattern.module;
  if (!rootKindOk) return false;
  const steps = chain.steps;
  if (steps.length !== pattern.steps.length) return false;
  let rootOk = pattern.names.has(chain.root.name);
  // `new m#*` / `m#*()` is the module's default export (CommonJS require, namespace import).
  if (!rootOk && chain.root.name === "*" && pattern.names.has("default") && ["new", "call"].includes(steps[0]?.kind)) rootOk = true;
  if (!rootOk) return false;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const p = pattern.steps[i];
    if (s.kind !== p.kind) return false;
    if (p.kind === "prop" && !p.names.has(s.name)) return false;
    if ((p.kind === "arg" || p.kind === "param") && s.index !== p.index) return false;
  }
  return true;
}

export const matchAny = (chain, patterns) => patterns.find((p) => matchChain(chain, p)) ?? null;

// Pattern a chain starts with (for values derived from a matched value: req.auth.user.id).
export function matchPrefix(chain, patterns) {
  if (!chain) return null;
  for (const p of patterns) {
    if (chain.steps.length < p.steps.length) continue;
    if (matchChain({ ...chain, steps: chain.steps.slice(0, p.steps.length) }, p)) return p;
  }
  return null;
}

// Trailing property names of a chain or pattern.
export function propTail(steps) {
  const out = [];
  for (let i = steps.length - 1; i >= 0 && steps[i].kind === "prop"; i--) out.unshift(steps[i]);
  return out;
}
