// Doors (S6): every way in from outside. Next.js route handlers, Server Functions,
// pages and proxy.ts; Express routes with the middleware that runs before them; and
// doors named in .bankrupt.json.
import { join } from "node:path";
import { isFunctionLike, propName, skipOuter, ts, walk } from "./parser.mjs";
import { matchAny } from "./values.mjs";

const MAX_CONTEXTS = 16;

export function createDoors(cx, values, guards) {
  const { rules, checker } = cx;
  const doors = [];
  const nx = rules.next;

  // ---------- shared ----------

  // Functions a handler expression stands for, unwrapping wrappers like auth(fn).
  // `wraps` collects each wrapper call and the argument the handler is passed in.
  function unwrap(expr, depth = 0, wraps = null) {
    const e = skipOuter(expr, { await: false });
    if (!e || depth > 6) return [];
    if (isFunctionLike(e)) return [e];
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
      const f = values.functionOfExpr(e) ?? values.resolveFunction(e);
      if (f) return [f];
      const def = values.definingExpr(e);
      return def && def !== e && ts.isCallExpression(def) ? unwrap(def, depth + 1, wraps) : [];
    }
    if (ts.isCallExpression(e)) {
      const handed = e.arguments.flatMap((a, index) => {
        const fns = unwrap(a, depth + 1, wraps);
        if (fns.length && wraps) wraps.push({ call: e, index });
        return fns;
      });
      if (handed.length) return handed;
      // export const POST = makeChatHandler(opts): no handler is passed in, so the function the factory returns is the handler.
      const factory = values.resolveFunction(e.expression);
      if (!factory?.body) return [];
      const outs = ts.isBlock(factory.body) ? values.returnsOf(factory).map((r) => r.expression) : [factory.body];
      return [...new Set(outs.flatMap((x) => unwrap(x, depth + 1)))];
    }
    return [];
  }

  function directives(node) {
    const out = new Set();
    const stmts = ts.isSourceFile(node) ? node.statements : node.body && ts.isBlock(node.body) ? node.body.statements : [];
    for (const s of stmts) {
      if (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)) out.add(s.expression.text);
      else break;
    }
    return out;
  }

  // Exported names of a module -> { location node, functions }.
  function exportsOf(sf) {
    const msym = checker.getSymbolAtLocation(sf);
    if (!msym) return new Map();
    const out = new Map();
    for (const sym of checker.getExportsOfModule(msym)) {
      const decl = sym.declarations?.[0];
      if (!decl || decl.getSourceFile() !== sf) continue;
      out.set(sym.name, exportTarget(sym, decl));
    }
    return out;
  }

  function exportTarget(sym, decl) {
    const wraps = [];
    if (ts.isFunctionDeclaration(decl)) return { node: decl, fns: decl.body ? [decl] : [], wraps };
    if (ts.isVariableDeclaration(decl)) return { node: decl.parent.parent, fns: decl.initializer ? unwrap(decl.initializer, 0, wraps) : [], wraps };
    if (ts.isBindingElement(decl)) {
      let n = decl;
      while (n && !ts.isVariableStatement(n)) n = n.parent;
      return { node: n ?? decl, fns: [], wraps };
    }
    if (ts.isExportAssignment(decl)) return { node: decl, fns: unwrap(decl.expression, 0, wraps), wraps };
    if (ts.isExportSpecifier(decl)) {
      const f = values.resolveFunction(decl.propertyName ?? decl.name);
      const a = values.resolveAlias(sym);
      const fns = f ? [f] : a.expr ? unwrap(a.expr, 0, wraps) : [];
      return { node: decl, fns, wraps };
    }
    return { node: decl, fns: [], wraps };
  }

  // Wrapper steps first (withSession(handler) runs its checks before the handler), then the handlers.
  const stepsOf = (t) => [...t.wraps.map((w) => ({ kind: "wrapper", call: w.call, index: w.index })), ...t.fns.map((fn) => ({ kind: "handler", fn }))];

  const addDoor = (d) => {
    d.location = cx.loc(d.node);
    d.key = `${d.location.file}:${d.location.line}`;
    d.notes ??= [];
    doors.push(d);
  };

  // ---------- Next.js ----------

  const appDirOf = (rel) => nx.app_dirs.find((d) => rel.startsWith(`${d}/`));
  const noExt = (rel) => rel.replace(/\.[^./]+$/, "");
  const baseName = (rel) => noExt(rel).split("/").pop();

  function routeOf(rel, appDir) {
    const segs = noExt(rel).slice(appDir.length + 1).split("/").slice(0, -1);
    return "/" + segs.filter((s) => !(s.startsWith("(") && s.endsWith(")")) && !s.startsWith("@")).join("/");
  }

  // A concrete path to test proxy matchers against: [id] -> x.
  const samplePath = (route) =>
    route.replace(/\/\[\[\.\.\.[^\]]+\]\]/g, "").replace(/\[\.\.\.[^\]]+\]/g, "x/y").replace(/\[[^\]]+\]/g, "x") || "/";

  function nextDoors() {
    for (const sf of cx.sourceFiles) cx.isolate({ file: cx.rel(sf.fileName) }, "finding Next.js doors", () => nextDoorsIn(sf));
  }

  function nextDoorsIn(sf) {
    const rel = cx.rel(sf.fileName);
    const dirs = directives(sf);
    const appDir = appDirOf(rel);
    const base = baseName(rel);
    const exp = () => exportsOf(sf);
    if (appDir && base === nx.route_file) {
      const route = routeOf(rel, appDir);
      for (const [name, t] of exp()) {
        if (nx.route_methods.includes(name)) addDoor({ kind: "route", method: name, route, proxyPath: samplePath(route), node: t.node, steps: stepsOf(t) });
      }
    } else if (appDir && nx.page_files.includes(base) && !dirs.has(nx.client_directive)) {
      const t = exp().get("default");
      const route = routeOf(rel, appDir);
      if (t) addDoor({ kind: "page", method: "GET", route, proxyPath: samplePath(route), node: t.node, steps: stepsOf(t) });
    } else if (nx.pages_api_dirs.some((d) => rel.startsWith(`${d}/`))) {
      const t = exp().get("default");
      const dir = nx.pages_api_dirs.find((d) => rel.startsWith(`${d}/`));
      const route = "/api/" + noExt(rel).slice(dir.length + 1).replace(/\/index$/, "");
      if (t) addDoor({ kind: "pages-api", method: "*", route, proxyPath: samplePath(route), node: t.node, steps: stepsOf(t) });
    }
    if (dirs.has(nx.server_directive)) {
      for (const [name, t] of exp()) {
        if (t.fns.length) addDoor({ kind: "server-function", method: "POST", route: `server function ${name}`, proxyPath: null, node: t.node, steps: stepsOf(t) });
      }
    } else {
      walk(sf, (n) => {
        if (isFunctionLike(n) && directives(n).has(nx.server_directive)) {
          const name = n.name && propName(n.name);
          addDoor({ kind: "server-function", method: "POST", route: `server function ${name ?? "(inline)"}`, proxyPath: null, node: n, steps: [{ kind: "handler", fn: n }] });
        }
      });
    }
  }

  // proxy.ts (or middleware.ts): which routes does its sign-in check cover?
  function analyzeProxy() {
    const sf = cx.sourceFiles.find((s) => nx.proxy_files.includes(noExt(cx.rel(s.fileName))));
    if (!sf) return null;
    const exp = exportsOf(sf);
    const entry = nx.proxy_exports.map((n) => exp.get(n)).find(Boolean);
    if (!entry) return null;
    addDoor({ kind: "proxy", method: "*", route: "every matched request", proxyPath: null, node: entry.node, steps: entry.fns.map((fn) => ({ kind: "handler", fn })) });

    const checks = [];
    walk(sf, (n) => {
      if (!ts.isCallExpression(n)) return;
      const d = guards.guardAtCall(n);
      if (d?.type === "auth") checks.push({ node: n, coverage: coverageOf(n) });
    });
    // export { auth as proxy } / export default auth(...): Auth.js wrapper
    for (const name of nx.proxy_exports) {
      const t = exp.get(name);
      if (!t) continue;
      const sym = checker.getExportsOfModule(checker.getSymbolAtLocation(sf)).find((s) => s.name === name);
      const decl = sym?.declarations?.[0];
      const expr = decl && (ts.isExportAssignment(decl) ? decl.expression : ts.isVariableDeclaration(decl) ? decl.initializer : ts.isExportSpecifier(decl) ? decl.propertyName ?? decl.name : null);
      if (!expr) continue;
      const def = skipOuter(expr);
      const chain = values.origin(ts.isCallExpression(def) ? def.expression : def);
      if (matchAny(chain, rules.proxyWrappers)) checks.push({ node: t.node, coverage: { all: true } });
    }
    if (!checks.length) return null;
    return { file: cx.rel(sf.fileName), checks, matcher: matcherOf(exp, sf) };
  }

  function coverageOf(node) {
    for (let n = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
      if (ts.isIfStatement(n) && n.thenStatement.pos <= node.pos && node.end <= n.thenStatement.end) {
        let test = skipOuter(n.expression, { await: false });
        let negate = false;
        if (ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken) {
          negate = true;
          test = skipOuter(test.operand, { await: false });
        }
        if (!ts.isCallExpression(test)) return { unknown: true };
        const def = values.definingExpr(test.expression);
        if (!def || !ts.isCallExpression(def) || !matchAny(values.origin(def.expression), rules.proxyRouteMatchers)) return { unknown: true };
        const pats = stringList(def.arguments[0]);
        return pats ? { patterns: pats, negate } : { unknown: true };
      }
    }
    return { all: true };
  }

  function stringList(expr) {
    const e = values.definingExpr(expr);
    if (!e) return null;
    if (ts.isStringLiteralLike(e)) return [e.text];
    if (!ts.isArrayLiteralExpression(e)) return null;
    const out = [];
    for (const el of e.elements) {
      const v = values.constValue(el);
      if (typeof v === "string") out.push(v);
      else {
        const src = values.resolveObject(el)?.props.get("source");
        const s = src && values.constValue(src.value);
        if (typeof s !== "string") return null;
        out.push(s);
      }
    }
    return out;
  }

  function matcherOf(exp, sf) {
    const cfg = exp.get("config");
    if (!cfg) return { all: true };
    const sym = checker.getExportsOfModule(checker.getSymbolAtLocation(sf)).find((s) => s.name === "config");
    const decl = sym?.valueDeclaration;
    const obj = decl && ts.isVariableDeclaration(decl) && values.resolveObject(decl.initializer);
    const m = obj?.props.get("matcher");
    if (!m) return { all: true };
    const pats = stringList(m.value);
    return pats ? { patterns: pats } : { unknown: true };
  }

  // Next.js / path-to-regexp style pattern -> RegExp.
  function toRegExp(p) {
    let out = "^";
    for (let i = 0; i < p.length; ) {
      const ch = p[i];
      if (ch === "(") {
        let depth = 0;
        let j = i;
        for (; j < p.length; j++) {
          if (p[j] === "\\") j++;
          else if (p[j] === "(") depth++;
          else if (p[j] === ")" && --depth === 0) break;
        }
        out += p.slice(i, j + 1);
        i = j + 1;
      } else if (ch === ":" && /[A-Za-z_]/.test(p[i + 1] ?? "")) {
        let j = i + 1;
        while (j < p.length && /\w/.test(p[j])) j++;
        const mod = p[j];
        const slash = out.endsWith("/");
        if (mod === "*" || mod === "+" || mod === "?") {
          if (slash) out = out.slice(0, -1);
          out += mod === "*" ? "(?:/.*)?" : mod === "+" ? "(?:/.+)" : "(?:/[^/]+)?";
          j++;
        } else out += "[^/]+";
        i = j;
      } else if (ch === "\\") {
        out += p.slice(i, i + 2);
        i += 2;
      } else if (ch === "*") {
        out += ".*";
        i++;
      } else {
        out += /[.^$+?{}[\]|]/.test(ch) ? `\\${ch}` : ch;
        i++;
      }
    }
    try {
      return new RegExp(`${out}/?$`);
    } catch {
      return null;
    }
  }

  const matches = (patterns, path) => {
    let unknown = false;
    for (const p of patterns) {
      const re = toRegExp(p);
      if (!re) unknown = true;
      else if (re.test(path)) return true;
    }
    return unknown ? null : false;
  };

  // "yes" | "no" | "unknown", with the check that covers the path.
  function proxyCovers(proxy, path) {
    if (!proxy) return { covered: "no" };
    const first = proxy.checks[0];
    if (path === null) return { covered: "unknown", check: first };
    if (proxy.matcher.unknown) return { covered: "unknown", check: first };
    if (proxy.matcher.patterns) {
      const m = matches(proxy.matcher.patterns, path);
      if (m === false) return { covered: "no" };
      if (m === null) return { covered: "unknown", check: first };
    }
    let unknown = null;
    for (const c of proxy.checks) {
      if (c.coverage.all) return { covered: "yes", check: c };
      if (c.coverage.unknown) unknown ??= c;
      else {
        const m = matches(c.coverage.patterns, path);
        if (m === null) unknown ??= c;
        else if (m !== c.coverage.negate) return { covered: "yes", check: c };
      }
    }
    return unknown ? { covered: "unknown", check: unknown } : { covered: "no" };
  }

  // ---------- Express ----------

  function expressDoors() {
    const ex = rules.express;
    const routers = new Map(); // creation node -> { isApp, regs: [], mounts: [] }
    const routerOf = (expr) => {
      const chain = values.origin(expr);
      if (!chain) return null;
      const isApp = !!matchAny(chain, ex.appPatterns);
      if (!isApp && !matchAny(chain, ex.routerPatterns)) return null;
      const node = [...chain.steps].reverse().find((s) => s.kind === "call" && s.node)?.node;
      if (!node) return null;
      if (!routers.has(node)) routers.set(node, { node, isApp, regs: [], mounts: [] });
      return routers.get(node);
    };

    const regs = [];
    for (const sf of cx.sourceFiles) {
      cx.isolate({ file: cx.rel(sf.fileName) }, "finding Express routes", () => walk(sf, (n) => {
        if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
        const method = n.expression.name.text;
        if (!ex.route_methods.includes(method) && method !== ex.use_method) return;
        let target = n.expression.expression;
        let path = null;
        const t = skipOuter(target, { await: false });
        if (ts.isCallExpression(t) && ts.isPropertyAccessExpression(t.expression) && t.expression.name.text === ex.route_method) {
          path = values.constValue(t.arguments[0]);
          target = t.expression.expression;
        }
        const router = routerOf(target);
        if (!router) return;
        let args = [...n.arguments];
        if (path === null && args.length && typeof values.constValue(args[0]) === "string") path = values.constValue(args.shift());
        args = args.flatMap((a) => (ts.isArrayLiteralExpression(skipOuter(a)) ? skipOuter(a).elements : [a]));
        const reg = { router, kind: method === ex.use_method ? "use" : "route", method, path: path ?? "", args, node: n, file: n.getSourceFile().fileName, pos: n.pos };
        router.regs.push(reg);
        regs.push(reg);
      }));
    }
    // Mounts: app.use("/api", router)
    for (const reg of regs) {
      if (reg.kind !== "use") continue;
      reg.args.forEach((a, i) => {
        const child = routerOf(a);
        if (child && child !== reg.router) child.mounts.push({ parent: reg.router, reg, index: i });
      });
    }

    const appliesTo = (usePath, routePath) => !usePath || usePath === "/" || routePath === usePath || routePath.startsWith(`${usePath.replace(/\/$/, "")}/`);

    // Middleware that runs before `pos` on `router`, then up through every mount.
    function contexts(router, before, routePath, seen = new Set()) {
      if (seen.has(router)) return [];
      seen = new Set([...seen, router]);
      const own = router.regs
        .filter((r) => r.kind === "use" && (r.file !== before.file || r.pos < before.pos) && appliesTo(r.path, routePath))
        .flatMap((r) => r.args.filter((a) => !routerOf(a)));
      if (router.isApp) return [{ middlewares: own, prefix: "", mounted: true }];
      if (!router.mounts.length) return [{ middlewares: own, prefix: "", mounted: false }];
      const out = [];
      for (const m of router.mounts) {
        const inline = m.reg.args.slice(0, m.index).filter((a) => !routerOf(a));
        const full = join2(m.reg.path, routePath);
        for (const up of contexts(m.parent, m.reg, full, seen)) {
          out.push({ middlewares: [...up.middlewares, ...inline, ...own], prefix: join2(up.prefix, m.reg.path), mounted: up.mounted });
        }
      }
      return out.slice(0, MAX_CONTEXTS);
    }

    for (const reg of regs) if (reg.kind === "route") cx.isolate(cx.loc(reg.node), "reading an Express route", () => routeDoors(reg));

    function routeDoors(reg) {
      const handlerArgs = reg.args;
      for (const ctx of contexts(reg.router, reg, reg.path)) {
        const steps = [];
        for (const mw of [...ctx.middlewares, ...handlerArgs.slice(0, -1)]) steps.push(...middlewareSteps(mw));
        const last = handlerArgs.at(-1);
        for (const fn of last ? unwrap(last) : []) steps.push({ kind: "handler", fn });
        addDoor({
          kind: "http-route",
          method: reg.method.toUpperCase(),
          route: `${reg.method === "all" ? "ALL" : reg.method.toUpperCase()} ${join2(ctx.prefix, reg.path) || "/"}`,
          proxyPath: null,
          node: reg.node,
          steps,
          mounted: ctx.mounted,
          notes: ctx.mounted ? [] : ["The router this route is on is not mounted anywhere the scanner could see."],
        });
      }
    }
  }

  function middlewareSteps(expr) {
    const d = guards.guardAtMiddleware(expr);
    if (d) return [{ kind: "guard", desc: d }];
    const fns = unwrap(expr);
    return fns.length ? fns.map((fn) => ({ kind: "middleware", fn })) : [{ kind: "opaque", expr }];
  }

  const join2 = (a, b) => `/${[a, b].join("/").split("/").filter(Boolean).join("/")}`.replace(/^\/$/, "") || "";

  // ---------- .bankrupt.json ----------

  function configDoors() {
    for (const e of cx.config.entries) {
      const sf = cx.program.getSourceFile(join(cx.root, e.file).split("\\").join("/"));
      const t = sf && exportsOf(sf).get(e.export);
      if (!t) {
        cx.skip({ kind: "config-error", file: e.file, detail: `.bankrupt.json names ${e.file} export ${e.export}, which was not found.` });
        continue;
      }
      addDoor({ kind: e.kind, method: "*", route: `${e.kind} ${e.export}`, proxyPath: null, node: t.node, steps: t.fns.map((fn) => ({ kind: "handler", fn })) });
    }
  }

  if (cx.isNext) nextDoors();
  const proxy = cx.isNext ? cx.isolate({}, "reading proxy.ts", analyzeProxy, null) : null;
  cx.isolate({}, "finding Express routes", expressDoors);
  cx.isolate({}, "reading doors from .bankrupt.json", configDoors);
  if (proxy) {
    for (const c of proxy.checks) {
      if (c.coverage.unknown) cx.skip({ kind: "proxy-coverage-unknown", ...cx.loc(c.node), detail: "The scanner could not tell which routes this proxy.ts check covers; it is assumed to cover them." });
    }
  }
  return { doors, proxy, proxyCovers };
}
