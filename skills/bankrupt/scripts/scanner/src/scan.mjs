// scan(root) -> report. Deterministic (S12): no network, no LLM, no clock, sorted output.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { createDoors } from "./doors.mjs";
import { createExposure } from "./exposure.mjs";
import { createFlow } from "./flow.mjs";
import { createGuards } from "./guards.mjs";
import { createLoops } from "./loops.mjs";
import { addCosts, loadPrices } from "./cost.mjs";
import { createPaid } from "./paid.mjs";
import { PARSER, createProgram, enclosingFunction, functionName, isFunctionLike, lineOf, loadCompilerOptions, propName, skipOuter, syntaxErrors, ts, walk } from "./parser.mjs";
import { discoverFiles, findWorkspace, globToRegExp, readConfig, readPackageJson, toPosix, workspaceSources } from "./project.mjs";
import { loadRules } from "./rules.mjs";
import { createValues, packageOf } from "./values.mjs";

export const SCHEMA = "bankrupt-scan/1";
export const VERSION = "0.1.0"; // tests/audit.test.mjs checks it against package.json
const CONF = { traced: 3, likely: 2, possible: 1 };
const SEV = { Critical: 4, High: 3, Medium: 2, Low: 1, Advisory: 0 };
const LOWER = { Critical: "High", High: "Medium", Medium: "Advisory", Advisory: "Advisory" };
const minConf = (...cs) => cs.reduce((a, b) => (CONF[b] < CONF[a] ? b : a), "traced");
const byLoc = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
const locKey = (l) => `${l.file}:${l.line}`;

export function scan(rootIn, opts = {}) {
  const root = resolve(rootIn);
  if (!existsSync(root)) throw new Error(`no such directory: ${rootIn}`);
  if (!statSync(root).isDirectory()) throw new Error(`not a folder: ${rootIn}; give the project's folder`);
  const rules = opts.rules ?? loadRules(opts.rulesDir);
  const limits = { maxFiles: opts.maxFiles ?? 5000, maxFileBytes: opts.maxFileBytes ?? 1_000_000 };
  const skipped = [];
  const skip = (s) => skipped.push(s);
  // A failure in one file, door, path or finding is reported and the scan goes on.
  const isolate = (where, what, fn, fallback) => {
    try {
      return fn();
    } catch (e) {
      skip({ kind: "internal-error", ...where, detail: `Scanner error while ${what}: ${e?.message ?? e}. This part was not checked; the rest of the scan went on.` });
      return fallback;
    }
  };

  // ---------- files ----------
  const files = discoverFiles(root, rules.languages, limits);
  const perLanguage = new Map();
  for (const u of files.unsupported) {
    const n = (perLanguage.get(u.language) ?? 0) + 1;
    perLanguage.set(u.language, n);
    if (n <= rules.languages.unsupported_list_limit) skip({ kind: "unsupported-file", file: u.file, language: u.language, detail: `${u.language} is not scanned yet.` });
  }
  for (const [language, n] of perLanguage) {
    const more = n - rules.languages.unsupported_list_limit;
    if (more > 0) skip({ kind: "unsupported-file", language, detail: `${more} more ${language} files not listed.` });
  }
  for (const u of files.unreadable) skip({ kind: "unreadable", file: u.file, detail: `This folder could not be read (${u.code}); nothing in it was scanned.` });
  if (files.ignoredFiles) skip({ kind: "ignored-files", detail: `${files.ignoredFiles} test and script files match ignore_files in rules/languages.json and were not scanned.` });
  for (const f of files.tooLarge) skip({ kind: "file-too-large", file: f, detail: `Larger than ${limits.maxFileBytes} bytes; not scanned.` });
  if (files.notScanned > 0) {
    skip({ kind: "file-limit-reached", detail: `Stopped at ${limits.maxFiles} files; ${files.notScanned} more source files were not scanned.` });
  }

  const pkg = readPackageJson(root);
  const config = readConfig(root);
  for (const p of config.problems) skip({ kind: "config-error", file: ".bankrupt.json", detail: p });
  if (pkg.error) skip({ kind: "config-error", file: "package.json", detail: pkg.error });
  const compiler = loadCompilerOptions(root);
  for (const p of compiler.problems) skip({ kind: "tsconfig-error", detail: p });

  const posix = (f) => f.split("\\").join("/");
  // A monorepo's own packages are imported by name, and their package.json often points at built
  // output (dist/) that is not there before a build. Map each name to the package's source, so
  // imports resolve to code the scanner can read.
  const workspace = findWorkspace(root);
  if (workspace) {
    const paths = { ...(compiler.options.paths ?? {}) };
    for (const [name, w] of [...workspace.packages].sort(([a], [b]) => (a < b ? -1 : 1))) {
      for (const [sub, file] of workspaceSources(w)) paths[sub ? `${name}/${sub}` : name] = [posix(file)];
      if (existsSync(join(w.dir, "src")) && !paths[`${name}/*`]) paths[`${name}/*`] = [`${posix(w.dir)}/src/*`];
    }
    compiler.options.paths = paths;
    if (!compiler.options.baseUrl && !compiler.options.pathsBasePath) compiler.options.pathsBasePath = posix(root);
  }
  const program = createProgram([...files.scanned, ...files.declarations].map(posix), compiler.options);
  const checker = program.getTypeChecker();
  const rel = (fileName) => toPosix(relative(root, fileName));
  // Code outside the scan root that the project imports and the compiler resolved (a workspace
  // package's source, a relative import that leaves the root) is scanned with the project.
  const supported = new Set(rules.languages.supported);
  const ignoreOutside = (rules.languages.ignore_files ?? []).map(globToRegExp);
  const outside = program.getSourceFiles().filter((sf) => {
    const r = rel(sf.fileName);
    if (!r.startsWith("../") || sf.isDeclarationFile || /\/node_modules\//.test(sf.fileName)) return false;
    const inner = r.replace(/^(\.\.\/)+/, "");
    return supported.has(extname(sf.fileName).toLowerCase()) && !ignoreOutside.some((re) => re.test(inner));
  }).sort((a, b) => (a.fileName < b.fileName ? -1 : 1));
  const room = Math.max(0, limits.maxFiles - files.scanned.length);
  if (outside.length > room) skip({ kind: "file-limit-reached", detail: `Stopped at ${limits.maxFiles} files; ${outside.length - room} source files outside the scan root that the project imports were not scanned.` });
  const sourceFiles = [...files.scanned.map((f) => program.getSourceFile(posix(f))).filter(Boolean), ...outside.slice(0, room)];
  const pathKeys = Object.keys(compiler.options.paths ?? {}).map((k) => k.replace(/\*.*$/, ""));

  const cx = {
    root, rules, program, checker, sourceFiles, config, skip, isolate,
    projectFiles: new Set(sourceFiles.map((sf) => sf.fileName)),
    rel,
    loc: (node) => ({ file: rel(node.getSourceFile().fileName), line: lineOf(node) }),
    isPathAlias: (spec) => pathKeys.some((k) => k && spec.startsWith(k)),
    paidByNode: new Map(),
    pathLimitHit: new Set(),
  };

  for (const sf of sourceFiles) {
    const errs = syntaxErrors(program, sf);
    if (errs.length) skip({ kind: "parse-error", file: rel(sf.fileName), line: errs[0].line, detail: `${errs[0].message} Results for this file may be incomplete.` });
  }

  const values = createValues(cx);
  const unread = new Map(); // local code not read: name -> { name, kind, paid_sdk, imported_at }
  const NOT_CODE = /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|json|md|mdx|txt|html|wasm)$|\.d\.[cm]?ts$|\.d$/i; // .d.ts and "x.d" specifiers are types, never run
  const paidModules = new Set([...rules.services.map((s) => s.package), ...rules.paidCalls.flatMap((c) => c.patterns.map((p) => p.module)), ...rules.modelFactories.flatMap((m) => m.patterns.map((p) => p.module))]);
  paidModules.delete("global");
  const missing = new Map(); // package -> affected call locations
  let nextImport = false;
  const fileOf = (sf) => ({ file: rel(sf.fileName) });
  for (const sf of sourceFiles) {
    isolate(fileOf(sf), "reading imports", () => walk(sf, (n) => {
      let spec = null;
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) spec = n.moduleSpecifier;
      else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
        const a = n.arguments[0];
        if (a && ts.isStringLiteralLike(a)) spec = a;
        else if (a) skip({ kind: "dynamic-import", ...cx.loc(n), detail: "Module name is computed at run time; whatever it loads is not traced." });
      }
      if (!spec) return;
      if (rules.next.detect.imports.some((m) => spec.text === m || spec.text.startsWith(`${m}/`))) nextImport = true;
      const where = values.classifySpecifier(spec);
      if (where.kind === "unresolved-local") skip({ kind: "unresolved-import", ...cx.loc(spec), detail: `Cannot resolve "${spec.text}"; calls through it are not traced.` });
      if (noteUnread(spec, where)) return; // a workspace package: not a package to install
      if (where.kind === "missing-package" && !missing.has(where.package)) missing.set(where.package, []);
    }));
  }
  // Local code the scanner could not read: a workspace package with no source it could find, or a
  // relative import out of the scan root that does not resolve. Named under "Not checked"; one that
  // lists a paid SDK among its dependencies makes the scan incomplete.
  function noteUnread(spec, where) {
    const t = spec.text;
    const wsName = workspace && [...workspace.packages.keys()].find((n) => t === n || t.startsWith(`${n}/`));
    if (where.kind === "local" || where.kind === "builtin") return !!wsName;
    if (wsName) {
      if (!unread.has(wsName)) {
        const pkg = workspace.packages.get(wsName).pkg;
        const deps = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies });
        unread.set(wsName, { name: wsName, kind: "workspace-package", paid_sdk: deps.filter((d) => paidModules.has(d)).sort(), imported_at: cx.loc(spec) });
      }
      return true;
    }
    if (where.kind !== "unresolved-local" || !t.startsWith(".") || NOT_CODE.test(t)) return;
    const name = rel(resolve(dirname(spec.getSourceFile().fileName), t));
    if (name.startsWith("../") && !unread.has(name)) unread.set(name, { name, kind: "local-import", paid_sdk: null, imported_at: cx.loc(spec) });
    return false;
  }
  cx.isNext =
    nextImport || rules.next.detect.dependencies.some((d) => pkg.dependencies.has(d)) || rules.next.detect.files.some((f) => existsSync(join(root, f)));

  // ---------- paid calls, doors, guards, loops ----------
  const paid = createPaid(cx, values);
  let paidCalls = sourceFiles.flatMap((sf) => isolate(fileOf(sf), "finding paid calls", () => paid.collect([sf]), [])).filter((p) => {
    if (p.endpoint?.kind !== "local") return true;
    const where = p.endpoint.url ?? `${p.endpoint.env.join(", ")}, declared local in .bankrupt.json`;
    skip({ kind: "local-endpoint", ...cx.loc(p.node), detail: `Sends requests to a server on this machine (${where}); not billed, so not checked.` });
    return false;
  });
  for (const p of paidCalls) {
    cx.paidByNode.set(p.node, p);
    if (p.via === "name-only" && p.chain.root.missing) missing.get(packageOf(p.chain.root.module))?.push(cx.loc(p.node));
  }
  // Paid calls in "use client" files run in the browser: no door, no server-side guard; BK009 reports them.
  const exposure = createExposure(cx, values);
  const inBrowser = new Set(paidCalls.filter((p) => exposure.clientOf(p.node.getSourceFile()) === "direct"));
  const flow = createFlow(cx, values);
  const guards = createGuards(cx, values, flow);
  const { doors, proxy, proxyCovers } = createDoors(cx, values, guards);
  const loops = createLoops(cx, values, flow);
  doors.sort((a, b) => byLoc(a.location, b.location) || a.route.localeCompare(b.route));

  // ---------- who pays: the API key the client is built with ----------
  // Each source of the key is one of: the owner's (an environment variable or a constant), the SDK's
  // default (no key, undefined, null: the SDK reads its environment variable, the owner's), the request
  // (body, headers, cookies, or a server function's argument), user data (a key read from a value whose
  // names say it is a user's record or settings: rules/endpoints.json user_key_words), or unknown.
  //   any owner or unknown source: the owner pays (as before; nothing says otherwise);
  //   only request and SDK-default sources, and the SDK's variable named nowhere in the project: the
  //     caller pays with their own key, so the call is not the owner's cost and is not checked;
  //   otherwise (user data, or a request key the SDK may back with the owner's variable): a review
  //     item, decided in .bankrupt.json "user_pays" (the user pays) or "not_guards" (the owner does).
  const serverFns = new Set(doors.filter((d) => d.kind === "server-function").flatMap((d) => d.steps.filter((s) => s.fn).map((s) => s.fn)));
  let callIndex = null; // callee name -> call sites
  let aliasIndex = null; // exported name ("default" for default imports) -> local names it is imported or re-exported as
  // import { makeClient as mk }, import run from "./summarize": the names a function may be used by.
  // Candidates only: callers check the symbol.
  const namesFor = (name) => {
    if (!aliasIndex) {
      aliasIndex = new Map();
      const add = (k, v) => aliasIndex.set(k, [...(aliasIndex.get(k) ?? []), v]);
      for (const sf of sourceFiles) walk(sf, (n) => {
        if ((ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) && n.propertyName) add(n.propertyName.text, n.name.text);
        if (ts.isImportClause(n) && n.name) add("default", n.name.text);
      });
    }
    return [...new Set([name, ...(aliasIndex.get(name) ?? []), ...(aliasIndex.get("default") ?? [])])];
  };
  // Uses of a declared name across the project, by symbol (also under the names it is imported or re-exported as).
  let idIndex = null;
  const realSym = (s) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  const notAUse = (n) => {
    const p = n.parent;
    return ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isExportSpecifier(p) || ts.isNamespaceImport(p) || ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) ||
      ts.isExpressionWithTypeArguments(p) || (ts.isQualifiedName(p) && p.right === n) || (ts.isPropertyAccessExpression(p) && p.name === n) ||
      ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === n);
  };
  const usesOf = (name) => {
    if (!idIndex) {
      idIndex = new Map();
      for (const sf of sourceFiles) walk(sf, (n) => { if (ts.isIdentifier(n)) idIndex.set(n.text, [...(idIndex.get(n.text) ?? []), n]); });
    }
    const sym = realSym(values.symbolOf(name));
    if (!sym) return [];
    return namesFor(name.text).flatMap((t) => idIndex.get(t) ?? []).filter((n) => n !== name && !notAUse(n) && realSym(values.symbolOf(n)) === sym).sort((a, b) => byLoc(cx.loc(a), cx.loc(b)));
  };
  const callersOf = (fn) => {
    const name = functionName(fn);
    if (!name) return [];
    if (!callIndex) {
      callIndex = new Map();
      for (const sf of sourceFiles) walk(sf, (n) => {
        if (!ts.isCallExpression(n)) return;
        const e = skipOuter(n.expression, { await: false });
        const nm = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : null;
        if (nm) callIndex.set(nm, [...(callIndex.get(nm) ?? []), n]);
      });
    }
    const names = namesFor(name);
    const calls = [...new Set(names.flatMap((nm) => callIndex.get(nm) ?? []))];
    return calls.filter((c) => values.resolveFunction(c.expression) === fn).sort((a, b) => byLoc(cx.loc(a), cx.loc(b))).slice(0, 20);
  };
  // A handler passed to a wrapper (POST = withKey(handle)) is called by the wrapper: the wrapper's calls of
  // that parameter, also when it passes the handler on (withKey -> wrap(true, handler)), up to 4 deep.
  const wrapperCalls = (w, i, depth = 0) => {
    const prm = w?.parameters?.[i];
    if (!prm || !ts.isIdentifier(prm.name) || depth > 4) return [];
    const sym = values.symbolOf(prm.name);
    const isSym = (a) => { const x = a && skipOuter(a, { await: false }); return !!x && ts.isIdentifier(x) && values.symbolOf(x) === sym; };
    return flow.callsIn(w).filter((c) => ts.isCallExpression(c)).flatMap((c) => {
      if (isSym(c.expression)) return [c];
      const j = c.arguments.findIndex(isSym);
      const g = j >= 0 ? values.resolveFunction(c.expression) : null;
      return g && g !== w ? wrapperCalls(g, j, depth + 1) : [];
    });
  };
  const handedSites = (fn) => {
    const passed = [];
    const at = (n) => { const p = n.parent; if (p && ts.isCallExpression(p) && p.arguments.includes(n)) passed.push([p, p.arguments.indexOf(n)]); };
    at(fn);
    const name = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name : null;
    if (name) for (const u of usesOf(name)) at(u);
    return passed.flatMap(([c, i]) => wrapperCalls(values.resolveFunction(c.expression), i)).slice(0, 20);
  };
  const KEYISH = /key|token|secret|credential/i;
  // The names along a.b.c back to its root variable, and the calls that variable is read from.
  const namesOf = (e, extra = []) => {
    const names = [...extra];
    let cur = skipOuter(e);
    for (let i = 0; i < 8 && cur; i++) {
      if (ts.isPropertyAccessExpression(cur)) { names.push(cur.name.text); cur = skipOuter(cur.expression); }
      else if (ts.isElementAccessExpression(cur)) { if (ts.isStringLiteralLike(cur.argumentExpression)) names.push(cur.argumentExpression.text); cur = skipOuter(cur.expression); }
      else if (ts.isCallExpression(cur)) cur = skipOuter(cur.expression);
      else if (ts.isIdentifier(cur)) {
        names.push(cur.text);
        const d = values.resolveAlias(values.symbolOf(cur)).sym?.valueDeclaration;
        cur = d && ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : null;
      } else break;
    }
    return names;
  };
  const userData = (e, extra) => {
    const names = namesOf(e, extra);
    return KEYISH.test(names[0] ?? "") && names.some((n) => rules.userKeyWords.test(n));
  };
  const keySources = (expr) => {
    const out = [];
    const seen = new Set();
    const go = (x, d) => {
      const e = skipOuter(x);
      if (!e) return;
      if (d > 8 || seen.has(e)) return void out.push({ kind: "unknown", node: e });
      seen.add(e);
      if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return void [e.left, e.right].forEach((s) => go(s, d + 1));
      if (ts.isConditionalExpression(e)) return void [e.whenTrue, e.whenFalse].forEach((s) => go(s, d + 1));
      if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) return void out.push({ kind: "default", node: e });
      if (typeof values.constValue(e) === "string" || paid.envNames(e).length) return void out.push({ kind: "owner", node: e });
      if (guards.fromRequest(e, 0)) return void out.push({ kind: "request", node: e });
      if (ts.isIdentifier(e)) {
        const decl = values.resolveAlias(values.symbolOf(e)).sym?.valueDeclaration;
        if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return go(decl.initializer, d + 1);
        if (decl && ts.isBindingElement(decl)) {
          // const { apiKey = fallback } = source
          if (decl.initializer) go(decl.initializer, d + 1);
          let h = decl;
          while (ts.isBindingElement(h)) h = h.parent.parent;
          const prop = propName(decl.propertyName ?? decl.name) ?? e.text;
          if (ts.isVariableDeclaration(h) && h.initializer) {
            if (guards.fromRequest(h.initializer, 0)) return void out.push({ kind: "request", node: e });
            return void out.push({ kind: userData(h.initializer, [prop]) ? "user-data" : "unknown", node: e });
          }
          if (ts.isParameter(h) && serverFns.has(h.parent)) return void out.push({ kind: "request", node: e });
          return void out.push({ kind: "unknown", node: e });
        }
        if (decl && ts.isParameter(decl) && isFunctionLike(decl.parent)) {
          if (serverFns.has(decl.parent)) return void out.push({ kind: "request", node: e }); // a server function's argument comes from the caller
          if (decl.initializer) go(decl.initializer, d + 1);
          const i = decl.parent.parameters.indexOf(decl);
          const sites = [...callersOf(decl.parent), ...handedSites(decl.parent)];
          if (!sites.length) return void out.push({ kind: "unknown", node: e });
          for (const c of sites) {
            if (c.arguments[i]) go(c.arguments[i], d + 1);
            else if (!decl.initializer) out.push({ kind: "default", node: c });
          }
          return;
        }
      }
      out.push({ kind: userData(e) ? "user-data" : "unknown", node: e });
    };
    go(expr, 0);
    return out;
  };
  let envText = null; // the project's code and env example files, to look for the SDK's own variable
  const named = (v) => {
    if (envText === null) {
      const examples = readdirSync(root).filter((n) => /env/i.test(n) && /example|sample|template/i.test(n) && !/\.(m?[jt]sx?|json|md)$/i.test(n)).sort();
      envText = [...sourceFiles.map((sf) => sf.text), ...examples.map((n) => { try { return readFileSync(join(root, n), "utf8"); } catch { return ""; } })].join("\n");
    }
    return new RegExp(`\\b${v}\\b`).test(envText);
  };
  const payerOf = (p) => {
    const ks = paid.apiKeySetting(p);
    if (!ks || ks.unknown || !ks.value) return { who: "owner" };
    const src = keySources(ks.value);
    if (!src.length || src.some((s) => s.kind === "owner" || s.kind === "unknown")) return { who: "owner" };
    const t = ks.value.getText().replace(/\s+/g, " ").trim();
    const value = t.length > 60 ? `${t.slice(0, 57)}...` : t;
    const location = cx.loc(ks.value);
    if (!src.some((s) => s.kind === "request" || s.kind === "user-data")) return { who: "owner" }; // only the SDK default
    const envSet = (ks.env ?? []).filter(named);
    if (src.every((s) => s.kind === "request" || s.kind === "default") && !envSet.length) return { who: "user", value, location };
    const why = src.some((s) => s.kind === "user-data")
      ? `The API key for this call (${value}) is read from what looks like a user's own record or settings, with no fallback to your key in the code.`
      : `The API key for this call (${value}) comes from the request, but when the request has none the SDK reads ${envSet.join(" or ")}, which this project names.`;
    return { who: "review", value, location, why };
  };
  const payer = new Map();
  for (const p of paidCalls) payer.set(p, isolate(cx.loc(p.node), "checking who pays", () => payerOf(p), { who: "owner" }));
  paidCalls = paidCalls.filter((p) => {
    const w = payer.get(p);
    if (w.who !== "user") return true;
    skip({ kind: "user-key", ...cx.loc(p.node), detail: `The API key comes from the request (${w.value}, ${locKey(w.location)}), with no fallback to your key: each caller pays with their own key, so this call is not your cost and was not checked.` });
    cx.paidByNode.delete(p.node);
    inBrowser.delete(p);
    return false;
  });

  // ---------- paths: door -> paid call ----------
  const findings = new Map();
  const reachedFrom = new Map(); // paid -> Map(doorKey -> { door, hops, conf })
  const pathLimiter = new Map(); // `${door.key}|${paid call}` -> the per-user rate limit on that path
  const leaks = rules.leaks;

  const add = (f) => {
    const k = `${f.rule}|${locKey(f.location)}|${f.entry ? locKey(f.entry) : "-"}`;
    const prev = findings.get(k);
    if (!prev || SEV[f.severity] > SEV[prev.severity] || (SEV[f.severity] === SEV[prev.severity] && CONF[f.confidence] > CONF[prev.confidence])) {
      findings.set(k, f);
    }
  };

  const entryOf = (door) => ({ file: door.location.file, line: door.location.line, kind: door.kind, method: door.method, route: door.route });
  const baseFinding = (rule, location, entry) => ({
    rule, title: leaks[rule].title, severity: leaks[rule].severity, confidence: "traced", tier: null, location, entry,
    path: [], model: null, cap: null, limiter: null, proxy_guard: null, endpoint: null, calls: [], retry: null, other_entries: [], notes: [], review: [], fix: leaks[rule].fix,
  });
  // What a reviewer should read: { file, line, what }, and the root cause it is grouped
  // under (a function, client or package; by default the line itself).
  // name: what the reviewer reads (a function, check or setting), when no group names it.
  const look = (loc, what, group = null, name = null) => ({ file: loc.file, line: loc.line, what, group, name });
  const flat = (text) => text.replace(/\s+/g, " ").trim();
  const short = (text) => { const t = flat(text); return t.length > 48 ? `${t.slice(0, t.lastIndexOf(" ", 47) > 20 ? t.lastIndexOf(" ", 47) : 47)} ...` : t; };
  const fnAt = (node) => { const fn = enclosingFunction(node); return (fn && functionName(fn)) || cx.rel(node.getSourceFile().fileName); };
  const nameOnly = (p) => look(cx.loc(p.node), `${p.chain.root.module} is not installed, so this call was matched by its name only. Install packages and scan again, or check that it is a ${p.chain.root.module} call.`,
    { key: `package:${p.chain.root.module}`, declare: null, name: p.chain.root.module, at: null });
  const unmounted = (door) => look(door.location, "The router this route is on is not mounted anywhere the scanner could see. Check whether the route is served.", null, `router of ${door.route}`);
  // bot.onNewMention(cb): the package runs cb later, so this route may not be what triggers the paid call.
  const handedLook = (call) => look(cx.loc(call), guards.handedWhat(call), guards.identityOf(call));
  // Unlinked code inside a callback handed to a function (createRecordHandler({ onCreate: async () => ... }))
  // is grouped under that function: the scanner cannot follow what it does with the callback.
  const handedTo = (node) => {
    for (let fn = enclosingFunction(node); fn; fn = enclosingFunction(fn)) {
      let p = fn.parent;
      while (p && (ts.isPropertyAssignment(p) || ts.isObjectLiteralExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p))) p = p.parent;
      if (p && ts.isCallExpression(p) && p.expression !== fn) {
        const id = guards.identityOf(p);
        if (id) return { ...id, key: `handed:${id.key}`, declare: null, what: `${id.name}() is handed this callback, and the scanner cannot see where it calls it.` };
      }
    }
    return null;
  };
  const noDoor = (loc, what, node) => {
    const via = node && handedTo(node);
    const refs = node ? referencesOf(node) : null;
    const main = look(loc, `No entry point the scanner found reaches this ${what}.${via ? ` ${via.what}` : ""} Check whether a user can trigger it, and name the route or server function that does.${refs?.refs.length ? ` The lines that use ${refs.name} follow.` : ""}`, via, node ? fnAt(node) : null);
    const lines = [main, ...(refs?.refs ?? []).map((r) => look(r.loc, r.what, via, null))];
    for (const x of lines) reachLines.add(x);
    return lines;
  };
  // ---------- where an unlinked paid call is used (reachability review) ----------
  // The function or variable holding the call (a handler a factory builds, a registry list or
  // object) is looked up across the project, then what holds each use, three levels deep.
  // At most 8 lines, nearest level first. A use inside an entry point says so and stops there.
  // Uses are found by name, and by the names the function is imported or re-exported as (namesFor).
  const MAX_REFS = 8;
  const MAX_DEPTH = 3;
  const REVIEW_DEPTH = 4; // calls deep, from a route named in a "reachable" decision
  const reviewDoors = new Map(); // paid call -> doors named for it in review
  const holderOf = (node) => {
    for (let n = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
      // A module-level variable; a local one inside a function is skipped for the function.
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && ts.isSourceFile(n.parent.parent?.parent)) return n.name;
      if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) return n.name;
      if ((ts.isMethodDeclaration(n) || ts.isPropertyDeclaration(n)) && ts.isClassLike(n.parent) && ts.isIdentifier(n.name)) return n.name;
    }
    return null;
  };
  let doorFns = null;
  const doorAt = (node) => {
    if (!doorFns) doorFns = new Map(doors.flatMap((d) => d.steps.filter((s) => s.kind === "handler" && s.fn).map((s) => [s.fn, d])));
    for (let n = node.parent; n; n = n.parent) if (doorFns.has(n)) return doorFns.get(n);
    return null;
  };
  const refMemo = new Map();
  function referencesOf(node) {
    const start = holderOf(node);
    if (!start) return null;
    if (refMemo.has(start)) return refMemo.get(start);
    const refs = [];
    let total = 0;
    const seen = new Set([realSym(values.symbolOf(start))]);
    let level = [start];
    for (let depth = 1; depth <= MAX_DEPTH && level.length; depth++) {
      const next = [];
      for (const h of level) {
        for (const u of usesOf(h)) {
          const loc = cx.loc(u);
          if (refs.some((r) => locKey(r.loc) === locKey(loc))) continue;
          total++;
          const door = doorAt(u);
          const inDoor = door ? ` It is inside the entry point ${door.route} (${locKey(door.location)}).` : "";
          if (refs.length < MAX_REFS) refs.push({ loc, what: `Uses ${h.text}, which holds ${depth === 1 ? "the paid call" : "a use listed above"}.${inDoor}` });
          if (door) continue;
          const up = holderOf(u);
          const s = up && realSym(values.symbolOf(up));
          if (s && !seen.has(s)) {
            seen.add(s);
            next.push(up);
          }
        }
      }
      level = next;
    }
    if (total > refs.length && refs.length) refs.at(-1).what += ` ${total - refs.length} more uses were not listed.`;
    const out = { name: start.text, refs };
    refMemo.set(start, out);
    return out;
  }
  // Who can trigger an unlinked call is the first question, and it is answered per
  // function it is handed to, class or file: every review line of the finding goes there.
  const unlinkedGroup = (node) => {
    const via = handedTo(node);
    if (via) return via;
    for (let n = node.parent; n; n = n.parent) {
      if (ts.isClassLike(n) && n.name) {
        const id = `${cx.rel(n.getSourceFile().fileName)}#${n.name.text}`;
        return { key: `unlinked:${id}`, ref: `unlinked:${id}`, declare: null, name: n.name.text, at: n };
      }
    }
    const file = cx.rel(node.getSourceFile().fileName);
    // Its own ref: the item's first line is also one call's file:line, which names that call alone.
    return { key: `unlinked:${file}`, ref: `unlinked:${file}`, declare: null, name: file, at: null };
  };
  // Only the "who can trigger it" lines move: a "reachable" decision answers that, not the cap or who pays.
  const reachLines = new WeakSet();
  const regroupUnlinked = (f, node) => {
    const g = unlinkedGroup(node);
    f.review = f.review.map((x) => {
      if (!reachLines.has(x)) return x;
      const y = { ...x, group: g };
      reachLines.add(y);
      return y;
    });
  };

  // A paid call to a custom endpoint has no price; one set at run time is one severity level lower.
  const applyEndpoint = (f, paids) => {
    const eps = paids.map((p) => p.endpoint ?? null);
    if (!eps.length || eps.some((e) => !e)) return;
    const e = eps[0];
    f.endpoint = e;
    if (eps.every((x) => x.billed === "unknown")) {
      f.severity = LOWER[f.severity];
      const name = e.env[0] ?? e.client.file;
      f.notes.push(`The client sends requests to a URL set at run time (${e.env.length ? e.env.join(", ") : "not readable from the code"}), so the cost cannot be priced and the severity is one level lower. Declare it in .bankrupt.json, for example "endpoints": { "${name}": "local" } or "billed".`);
      f.review.push(look(e.client, `This client's base URL is set at run time${e.env.length ? ` (${e.env.join(", ")})` : ""}. If it points at a local model server the call is not billed; say which in .bankrupt.json "endpoints" under "${name}": "local" or "billed".`, null, `client baseURL${e.env.length ? ` (${e.env.join(", ")})` : ""}`));
    } else if (e.url) f.notes.push(`The client sends requests to ${e.url}, not the provider's own API; no price is given.`);
  };

  // Each step of a door in order, with the guards of the wrappers and middleware that run before it.
  function walkDoor(door, onStep) {
    const before = []; // guards from middleware and wrappers that run before this step
    const beforeReview = []; // code in wrappers that could be a guard the rules do not know
    for (const step of door.steps) {
      if (step.kind === "guard") {
        before.push(step.desc);
        continue;
      }
      if (step.kind === "wrapper") {
        const w = guards.wrapperGuards(step.call, step.index);
        before.push(...w.guards);
        beforeReview.push(...w.review);
        continue;
      }
      if (step.kind === "opaque") continue;
      onStep(step, before, beforeReview);
      if (step.kind === "middleware") {
        const m = guards.middlewareGuards(step.fn);
        before.push(...m.guards);
        beforeReview.push(...m.review);
      }
    }
  }
  for (const door of doors) {
    isolate(door.location, `following ${door.route}`, () => walkDoor(door, (step, before, beforeReview) => {
      for (const r of flow.reach(step.fn)) {
        const handed = r.hops.map((h, i) => guards.handedToPackage(h, r.hops[i + 1]?.fn)).find(Boolean) ?? null;
        const conf = minConf(r.paid.via === "name-only" || handed ? "likely" : "traced", door.mounted === false ? "likely" : "traced");
        if (!reachedFrom.has(r.paid)) reachedFrom.set(r.paid, new Map());
        const had = reachedFrom.get(r.paid).get(door.key);
        if (!had || (had.handed && !handed)) reachedFrom.get(r.paid).set(door.key, { door, hops: r.hops, conf, handed });
        isolate(door.location, `checking guards from ${door.route} to ${locKey(cx.loc(r.paid.node))}`, () => evaluatePath(door, before, beforeReview, r, conf, handed));
      }
    }));
  }

  // byReview: the review entry that linked this path (the scanner did not trace it; see linkByReview).
  function evaluatePath(door, before, beforeReview, r, pathConf, handed, byReview = null) {
    const auth = { effective: before.filter((d) => d.type === "auth"), unchecked: [] };
    const rate = { effective: before.filter((d) => d.type === "rate"), unchecked: [] };
    const hints = [];
    const suspects = [...beforeReview];
    for (const hop of r.hops) {
      const g = guards.guardsBefore(hop.fn, hop.call);
      auth.effective.push(...g.auth.effective);
      auth.unchecked.push(...g.auth.unchecked);
      rate.effective.push(...g.rate.effective);
      rate.unchecked.push(...g.rate.unchecked);
      hints.push(...g.hints);
      suspects.push(...g.review);
    }
    // A cron or webhook secret: only the operator reaches this call, so there is no user to sign in or limit.
    if ([...before, ...auth.effective, ...rate.effective].some((d) => d.type === "operator")) return;
    const review = suspects.map((x) => look(cx.loc(x.node), x.what, x.group, x.name ?? fnAt(x.node)));
    if (r.paid.via === "name-only") review.push(nameOnly(r.paid));
    if (door.mounted === false) review.push(unmounted(door));
    if (handed) review.push(handedLook(handed));
    const location = cx.loc(r.paid.node);
    const entry = entryOf(door);
    const path = byReview ? [{ file: entry.file, line: entry.line }, location] : [{ file: entry.file, line: entry.line }, ...r.hops.map((h) => cx.loc(h.call))];
    const notes = [...door.notes];
    if (byReview) notes.push(linkNote(door, byReview));
    if (r.paid.via === "name-only") notes.push(`${r.paid.chain.root.module} is not installed: this call was matched by name only.`);

    let signedIn = auth.effective.length > 0 ? "yes" : null;
    let proxyCheck = null;
    if (!signedIn) {
      const cov = door.kind === "proxy" ? { covered: "no" } : proxyCovers(proxy, door.proxyPath);
      if (cov.covered !== "no") {
        signedIn = "proxy";
        proxyCheck = cov.check;
      } else signedIn = auth.unchecked.length ? "unchecked" : "none";
    }

    if (signedIn !== "yes") {
      const f = baseFinding("BK001", location, entry);
      f.path = path;
      f.notes = [...notes];
      f.review = [...review];
      if (signedIn === "proxy") {
        f.confidence = "possible";
        f.proxy_guard = cx.loc(proxyCheck.node);
        f.notes.push(`Sign-in is checked only in ${f.proxy_guard.file} (line ${f.proxy_guard.line}). Next.js documents proxy checks as optimistic; check the session in the handler too.`);
        f.review.push(look(f.proxy_guard, "Sign-in is checked only here, in proxy.ts. Check whether the handler checks the session too.", null, "sign-in check in proxy.ts"));
      } else if (signedIn === "unchecked") {
        f.confidence = minConf(pathConf, "likely");
        f.notes.push(`A sign-in call runs (${locKey(cx.loc(auth.unchecked[0].node))}) but its result is not checked before the paid call.`);
        f.review.push(look(cx.loc(auth.unchecked[0].node), "This sign-in call runs, but the scanner sees no check of its result before the paid call. Check whether a missing session stops the request.", guards.identityOf(auth.unchecked[0].node)));
      } else f.confidence = pathConf;
      if (rate.effective.length) f.notes.push(`A rate limit runs on this path (${locKey(cx.loc(rate.effective[0].node))}), keyed by ${rate.effective[0].key?.class ?? "unknown"}.`);
      applyEndpoint(f, [r.paid]);
      if (byReview) f.linked_by_review = true;
      add(f);
      // BK002 is folded into a confirmed BK001 (anonymous callers). When sign-in is only
      // unproven, the review may clear BK001, so BK002 is judged on its own; so it is when the
      // owner accepts BK001 (a public demo route still needs a limit).
      const acceptedHere = config.accepted.some((a) => a.rule === "BK001" && a.at === locKey(location) && (!a.route || entry?.route === a.route));
      if (signedIn !== "proxy" && f.confidence === "traced" && !f.review.length && !acceptedHere) return;
    }

    const keyClass = (d) => (typeof d.key?.class === "string" ? d.key.class : "unknown");
    const userLimit = rate.effective.find((d) => keyClass(d) === "user");
    if (userLimit && !pathLimiter.has(`${door.key}|${locKey(location)}`)) pathLimiter.set(`${door.key}|${locKey(location)}`, userLimit);
    if (userLimit) return;
    const f = baseFinding("BK002", location, entry);
    f.path = path;
    f.notes = [...notes];
    f.review = [...review];
    const limiterOf = (d) => ({ ...cx.loc(d.node), key: keyClass(d), library: d.library });
    const ipish = rate.effective.find((d) => keyClass(d) === "ip");
    const client = rate.effective.find((d) => keyClass(d) === "client");
    const unknown = rate.effective.find((d) => keyClass(d) === "unknown");
    if (ipish) {
      f.severity = leaks.BK002.severity_ip_only;
      f.confidence = pathConf;
      f.limiter = limiterOf(ipish);
      f.notes.push(`The rate limit at ${locKey(f.limiter)} is keyed by IP address, not by user.`);
    } else if (client) {
      f.confidence = pathConf;
      f.limiter = limiterOf(client);
      f.notes.push(`The rate limit at ${locKey(f.limiter)} is keyed by a value the caller sends, so a caller can change it on every request.`);
    } else if (unknown) {
      f.severity = leaks.BK002.severity_ip_only;
      f.confidence = "possible";
      f.limiter = limiterOf(unknown);
      f.notes.push(`The scanner could not tell what the rate limit at ${locKey(f.limiter)} is keyed by. If it is the user, accept this finding in .bankrupt.json with a reason.`);
      f.review.push(look(f.limiter, "Check what this rate limit is keyed by. If it is the signed-in user, this finding can be dismissed.", null, `${f.limiter.library} rate limit`));
    } else if (rate.unchecked.length) {
      f.confidence = minConf(pathConf, "likely");
      f.limiter = limiterOf(rate.unchecked[0]);
      f.notes.push(`A rate limit runs at ${locKey(f.limiter)} but its result is not checked before the paid call.`);
      f.review.push(look(f.limiter, "This rate limit runs, but the scanner sees no check of its result before the paid call. Check whether going over the limit stops the request.", null, `${f.limiter.library} rate limit`));
    } else if (hints.length) {
      f.confidence = "possible";
      const h = hints[0];
      const name = ts.isPropertyAccessExpression(h.expression) ? h.expression.name.text : h.expression.getText();
      f.notes.push(`${name} (${locKey(cx.loc(h))}) may be a limit the scanner does not recognise. If it limits each user, accept this finding in .bankrupt.json with a reason.`);
    } else f.confidence = pathConf;
    if (signedIn === "proxy") f.notes.push("Signed in by proxy.ts only.");
    applyEndpoint(f, [r.paid]);
    if (byReview) f.linked_by_review = true;
    add(f);
  }
  const linkNote = (door, e) => `Path linked by review: the scanner did not trace this call from ${door.route}; ${e.decided_by === "user" ? "the owner" : "the review"} named that route (${e.reason}). The scanner checked the route's sign-in and limits itself.`;

  // ---------- dead code ----------
  // A paid call no door reaches, in a function nothing references, whose only call is in a
  // comment (`// await checkContent(x)`), is not reported.
  // shortcut: the name is matched as text across the project; a same-named live function elsewhere keeps it.
  const dead = new Set();
  let idCount = null; // identifier text -> uses outside declarations, built on first need
  const commented = (name) => {
    const re = new RegExp(`\\b${name}\\s*\\(`);
    return sourceFiles.some((sf) => (sf.text.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g) ?? []).some((c) => re.test(c)));
  };
  // The name of the function or method holding a paid call no door reaches, when nothing in the scanned
  // code uses that name or the function (a default import, an alias, a value handed on); else null.
  const uncalledName = (p) => {
    if (reachedFrom.has(p)) return null;
    let fn = enclosingFunction(p.node);
    while (fn && !functionName(fn)) fn = enclosingFunction(fn);
    const name = fn && functionName(fn);
    if (!name) return null;
    if (!idCount) {
      idCount = new Map();
      for (const sf of sourceFiles) walk(sf, (n) => {
        if (!ts.isIdentifier(n)) return;
        const d = n.parent;
        if ((ts.isVariableDeclaration(d) || ts.isFunctionDeclaration(d) || ts.isPropertyAssignment(d) || ts.isMethodDeclaration(d)) && d.name === n) return;
        idCount.set(n.text, (idCount.get(n.text) ?? 0) + 1);
      });
    }
    return idCount.get(name) || referencesOf(p.node)?.refs.length ? null : name;
  };
  for (const p of paidCalls) {
    const name = uncalledName(p);
    if (!name || !commented(name)) continue;
    dead.add(p);
    skip({ kind: "dead-code", ...cx.loc(p.node), detail: `${name} is never called; its only call is in a comment. Not reported.` });
  }
  const live = paidCalls.filter((p) => !dead.has(p));

  // ---------- BK005: output caps ----------
  const firstReach = (p) => {
    const m = reachedFrom.get(p);
    if (!m) return null;
    return [...m.values()].sort((a, b) => Number(!!a.handed) - Number(!!b.handed) || byLoc(a.door.location, b.door.location))[0];
  };
  const others = (p, first) =>
    [...(reachedFrom.get(p)?.values() ?? [])].filter((x) => x !== first).map((x) => entryOf(x.door)).sort(byLoc);

  // Each way the settings can turn out (conditional spreads), across the call and constructor objects.
  const settingVariants = (objs) => objs.reduce((acc, o) => acc.flatMap((a) => values.variants(o).map((v) => [...a, v])), [[]]).slice(0, 16);
  // Largest constant a cap can take, or null when part of it is computed at run time.
  // shortcut: `x ?? 4096` is read as 4096; a value a caller passes in is not checked.
  const capMax = (expr) => {
    const e = skipOuter(expr, { await: false });
    if (ts.isConditionalExpression(e)) {
      const [a, b] = [capMax(e.whenTrue), capMax(e.whenFalse)];
      return a === null || b === null ? null : Math.max(a, b);
    }
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return capMax(e.right);
    const ns = values.constNumbers(e); // a constant table indexed at run time: its largest row
    return ns ? Math.max(...ns) : null;
  };
  // Worst first: no cap, a cap that may be undefined, settings not seen, a computed cap, a number.
  const CAP_ORDER = ["absent", "optional", "unknown", "runtime", "const"];

  // The output cap of a paid call, worst variant first; null when the call has no cap setting.
  // A call whose output is images (an image model, or a result read only for its files or images) is
  // billed per image, not per output token, so an output-token cap does not bound it: no BK005.
  const IMAGE_MODEL = /(^|[-_./:])(image|imagen|dall-e)([-_./:]|$)/i;
  const IMAGE_FIELDS = new Set(["files", "images", "image"]);
  const imageOutput = (p) => {
    if (p.model?.id && IMAGE_MODEL.test(p.model.id)) return true;
    let n = p.node;
    while (n.parent && (ts.isAwaitExpression(n.parent) || ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent))) n = n.parent;
    const at = n.parent;
    if (at && ts.isPropertyAccessExpression(at) && at.expression === n) return IMAGE_FIELDS.has(at.name.text);
    if (!at || !ts.isVariableDeclaration(at) || at.initializer !== n) return false;
    if (ts.isObjectBindingPattern(at.name)) return at.name.elements.length > 0 && at.name.elements.every((el) => !el.dotDotDotToken && IMAGE_FIELDS.has(propName(el.propertyName ?? el.name)));
    const uses = ts.isIdentifier(at.name) ? usesOf(at.name) : [];
    return uses.length > 0 && uses.every((u) => ts.isPropertyAccessExpression(u.parent) && u.parent.expression === u && IMAGE_FIELDS.has(u.parent.name.text));
  };
  const capOf = (p) => {
    if (p.rule.output_cap === null || imageOutput(p)) return null;
    const variantCaps = settingVariants(p.settings).map((settings) => {
      let cap = { status: "absent" };
      for (const key of p.rule.output_cap) {
        const s = values.getSetting(settings, key);
        if (s.status === "found") {
          const v = capMax(s.value);
          if (v !== null) return { ...s, status: "const", expr: s.value, value: v };
          return { ...s, status: values.mayBeUndefined(s.value) && !p.rule.cap_required ? "optional" : "runtime", expr: s.value };
        }
        if (s.status === "unknown") cap = s;
      }
      return cap;
    }).filter((c) => !(c.status === "absent" && p.rule.cap_required)); // a required cap left out is rejected by the API: no cost
    if (!variantCaps.length) return null;
    const status = CAP_ORDER.find((st) => variantCaps.some((c) => c.status === st));
    const cap = variantCaps.filter((c) => c.status === status).reduce((a, b) => (b.value > a.value ? b : a));
    return { status, cap, someBranches: variantCaps.length > 1 && variantCaps.some((c) => c.status !== status) };
  };
  const capMemo = new Map();
  const capFor = (p) => {
    if (!capMemo.has(p)) capMemo.set(p, capOf(p));
    return capMemo.get(p);
  };
  // How many times the SDK retries a failed call: maxRetries set in code, else the SDK default.
  const retriesOf = (p) => {
    const d = p.rule.sdk_defaults ?? {};
    for (const key of d.retries_setting ?? []) {
      const s = values.getSetting(p.settings, key);
      if (s.status !== "found") continue;
      const v = values.constValue(s.value);
      return typeof v === "number" ? { value: v, from: "code", setting: key, ...cx.loc(s.node) } : { value: null, from: "run-time", setting: key, ...cx.loc(s.node) };
    }
    return { value: d.max_retries ?? null, from: d.max_retries == null ? "unknown" : "sdk-default", setting: null, source: d.source ?? null };
  };

  const capFinding = (p) => {
    const c = capFor(p);
    if (!c) return;
    const { status, cap, someBranches } = c;
    const location = cx.loc(p.node);
    const model = p.model ? { ...p.model } : null;
    const maxNote = model?.max_output_tokens ? ` One call can produce up to ${model.max_output_tokens} tokens (${model.id}).` : "";
    let f = null;
    if (status === "const") {
      const v = cap.value;
      if (!model?.max_output_tokens) {
        skip({ kind: "model-not-in-table", ...location, detail: model ? `Model ${model.id} is not in rules/models.json; its cap of ${v} could not be compared.` : `The model could not be resolved; its cap of ${v} could not be compared.` });
        return;
      }
      if (v < rules.nearMaxRatio * model.max_output_tokens) return;
      f = baseFinding("BK005", location, null);
      f.cap = { ...cx.loc(cap.node), value: v };
      f.notes.push(`The cap of ${v} tokens is ${v >= model.max_output_tokens ? "the" : "near the"} maximum output of ${model.id} (${model.max_output_tokens} tokens).`);
    } else if (status === "optional") {
      f = baseFinding("BK005", location, null);
      f.cap = { ...cx.loc(cap.node), value: null };
      f.notes.push(`The cap (${cap.expr.getText()}) may be undefined: it is optional and has no default, and when it is undefined no cap is sent.${maxNote}`);
    } else if (status === "unknown") {
      f = baseFinding("BK005", location, null);
      f.confidence = "possible";
      f.notes.push("No output cap is visible, but part of the settings is built elsewhere and may set one.");
      const arg = p.node.arguments[p.rule.config_arg];
      f.review.push(look(cx.loc(arg ?? p.node), "Part of the settings for this call is built elsewhere. Check whether it sets an output cap.", null, `settings ${short((arg ?? p.node).getText())}`));
    } else if (status === "runtime") {
      f = baseFinding("BK005", location, null);
      f.confidence = "possible";
      f.cap = { ...cx.loc(cap.node), value: null };
      f.notes.push(`The output cap is computed at run time (${cap.expr.getText()}).`);
      // One item: the cap line and the definition of every table it reads, so the reviewer may read them.
      const group = { key: `cap:${locKey(f.cap)}`, declare: null, name: `output cap ${short(cap.expr.getText())}`, at: cap.node };
      f.review.push(look(f.cap, `The output cap is computed at run time (${flat(cap.expr.getText())}). Check its largest value${model?.max_output_tokens ? ` against the maximum output of ${model.id} (${model.max_output_tokens} tokens)` : ""}.`, group));
      for (const t of values.tablesIn(cap.expr)) {
        f.review.push(look(cx.loc(t.node), `The cap reads ${t.name}, which the scanner cannot read as constant. Its definition is lines ${t.first}-${t.last} of ${cx.loc(t.node).file}: read all of them.`, group));
      }
    } else {
      f = baseFinding("BK005", location, null);
      f.notes.push(someBranches ? `The cap is set on only some branches of a conditional spread; on the others no cap is sent.${maxNote}` : maxNote ? `No output cap:${maxNote}` : "No output cap is set.");
    }
    if (model && !model.max_output_tokens) {
      skip({ kind: "model-not-in-table", ...location, detail: `Model ${model.id} is not in rules/models.json; the cost of a maximum-length answer is unknown.` });
    }
    f.model = model;
    const first = firstReach(p);
    if (first) {
      f.entry = entryOf(first.door);
      f.path = [{ file: f.entry.file, line: f.entry.line }, ...first.hops.map((h) => cx.loc(h.call))];
      f.other_entries = others(p, first);
      f.confidence = minConf(f.confidence, first.conf);
      const lim = pathLimiter.get(`${first.door.key}|${locKey(location)}`);
      // shortcut: the per-user limit is read on the first door only; other doors to the same call have their own findings when unlimited.
      if (lim) f.rate_limit = { library: lim.library, ...guards.limitOf(lim) };
      if (first.door.mounted === false) f.review.push(unmounted(first.door));
      if (first.handed) f.review.push(handedLook(first.handed));
    } else {
      f.confidence = "possible";
      f.notes.push("No door the scanner found reaches this call.");
      f.review.push(...noDoor(location, "call", p.node));
    }
    if (p.via === "name-only") {
      f.notes.push(`${p.chain.root.module} is not installed: this call was matched by name only.`);
      f.review.push(nameOnly(p));
    }
    applyEndpoint(f, [p]);
    if (!first) regroupUnlinked(f, p.node);
    add(f);
  };
  for (const p of live) if (!inBrowser.has(p)) isolate(cx.loc(p.node), "checking the output cap", () => capFinding(p));

  // ---------- BK003: loops ----------
  // Which doors reach each function (inline callbacks included), for loops and recursion.
  const fnDoor = new Map();
  for (const door of doors) {
    const queue = door.steps.filter((s) => s.fn).map((s) => s.fn);
    const seen = new Set();
    isolate(door.location, `following ${door.route} for loops`, () => { while (queue.length) {
      const fn = queue.shift();
      if (seen.has(fn)) continue;
      seen.add(fn);
      if (!fnDoor.has(fn)) fnDoor.set(fn, door);
      walk(fn, (n) => {
        if (isFunctionLike(n) && !seen.has(n) && !ts.isFunctionDeclaration(n) && !ts.isMethodDeclaration(n)) {
          if (!fnDoor.has(n)) fnDoor.set(n, door);
        }
      });
      for (const c of flow.callsIn(fn)) queue.push(...flow.callTargets(c));
    } });
  }
  const doorForNode = (node) => {
    for (let fn = node && isFunctionLike(node) ? node : node && node.parent; fn; fn = fn.parent) {
      if (isFunctionLike(fn) && fnDoor.has(fn)) return fnDoor.get(fn);
    }
    return null;
  };

  const allLoops = [
    ...sourceFiles.flatMap((sf) => isolate(fileOf(sf), "finding loops", () => [...loops.statementLoops([sf]), ...loops.recursionLoops([sf])], [])),
    ...loops.sdkLoops(paidCalls),
  ];
  // The paid calls a loop makes: its own, or those of the helpers it calls.
  const paidOfLoop = (l) => l.calls.flatMap((c) => (cx.paidByNode.has(c) ? [cx.paidByNode.get(c)] : flow.callTargets(c).flatMap((t) => flow.reach(t).map((x) => x.paid))));
  // A bounded retry after a billed answer multiplies the ceiling of one request (cost.mjs).
  const appRetry = new Map();
  for (const l of allLoops) {
    if (!l.bounded || l.retry !== "billed" || !l.attempts) continue;
    for (const p of paidOfLoop(l)) if ((appRetry.get(p)?.attempts ?? 0) < l.attempts) appRetry.set(p, { kind: "billed", attempts: l.attempts, ...cx.loc(l.at ?? l.node) });
  }
  const loopFinding = (l) => {
    if (l.bounded || l.calls.every((c) => dead.has(cx.paidByNode.get(c)))) return;
    // A retry (the same request again after an error or a rejected answer) is BK004, not BK003.
    const location = cx.loc(l.at ?? l.node);
    const f = baseFinding(l.retry ? "BK004" : "BK003", location, null);
    if (l.retry) {
      f.retry = l.retry;
      f.notes.push(l.retry === "billed"
        ? "Each retry follows an answer the code rejected, and that answer was billed. Nothing limits the attempts, so one request has no upper limit."
        : "Each retry follows a failed call. Failed calls are mostly not billed, so retries are not priced; but nothing stops them, and a call that fails after it starts answering (a timeout, a dropped stream) can be billed.");
    }
    f.calls = [...new Map(l.calls.map((c) => [locKey(cx.loc(c)), cx.loc(c)])).values()].sort(byLoc);
    let door = null;
    let handed = null;
    if (l.kind === "sdk-loop") {
      const reached = l.calls.map((c) => firstReach(cx.paidByNode.get(c))).filter(Boolean).sort((a, b) => Number(!!a.handed) - Number(!!b.handed) || byLoc(a.door.location, b.door.location));
      door = reached[0]?.door ?? null;
      handed = reached[0]?.handed ?? null;
    } else {
      door = doorForNode(l.fn ?? l.node);
      handed = door ? guards.handedToPackage({ call: l.node, fn: null }, null) : null;
    }
    const viaNameOnly = l.calls.some((c) => cx.paidByNode.get(c)?.via === "name-only");
    if (door) {
      f.entry = entryOf(door);
      f.path = [{ file: f.entry.file, line: f.entry.line }, location];
      f.confidence = minConf(viaNameOnly ? "likely" : "traced", door.mounted === false ? "likely" : "traced");
      f.notes.push(...door.notes);
      if (door.mounted === false) f.review.push(unmounted(door));
      if (handed) f.review.push(handedLook(handed));
    } else {
      f.confidence = "possible";
      f.notes.push("No door the scanner found reaches this loop.");
      f.review.push(...noDoor(location, "loop", l.node));
    }
    for (const c of l.calls) if (cx.paidByNode.get(c)?.via === "name-only") f.review.push(nameOnly(cx.paidByNode.get(c)));
    if (l.kind === "recursion") f.notes.push(l.retry ? "The function calls itself again with the same arguments and no attempt limit." : "The function calls itself with no depth limit.");
    if (l.note) f.notes.push(l.note);
    applyEndpoint(f, paidOfLoop(l));
    if (!door) regroupUnlinked(f, l.node);
    add(f);
  };
  for (const l of allLoops) isolate(cx.loc(l.node), "checking a loop", () => loopFinding(l));

  // ---------- BK009: a provider key or client in browser code ----------
  // In a "use client" file: one confirmed finding per file, at its first exposing line. In a file
  // a client file imports: one needs-review finding per file, naming the import. In server code,
  // a NEXT_PUBLIC_ provider key or dangerouslyAllowBrowser: needs-review, one per line.
  const exposures = new Map(); // file -> { sf, lines: [{ node, why }] }
  const expose = (sf, node, why) => {
    if (!exposures.has(sf.fileName)) exposures.set(sf.fileName, { sf, lines: [] });
    exposures.get(sf.fileName).lines.push({ node, why });
  };
  for (const sf of sourceFiles) isolate(fileOf(sf), "looking for provider keys", () => exposure.keyLines(sf).forEach((k) => expose(sf, k.node, k.why)));
  for (const p of live) {
    const sf = p.node.getSourceFile();
    if (!exposure.clientOf(sf)) continue;
    const ctorHere = p.ctor && p.ctor.getSourceFile() === sf;
    expose(sf, ctorHere ? p.ctor : p.node, ctorHere ? `creates the ${p.rule.service} client in browser code` : `makes a ${p.rule.service} call (${p.rule.id}) in browser code, so the browser needs the key`);
  }
  for (const { sf, lines } of [...exposures.values()].sort((a, b) => (a.sf.fileName < b.sf.fileName ? -1 : 1))) {
    isolate(fileOf(sf), "checking provider keys in browser code", () => {
      const sorted = lines.sort((a, b) => a.node.getStart() - b.node.getStart());
      const said = [...new Set(sorted.map((x) => `Line ${cx.loc(x.node).line} ${x.why}.`))];
      const where = exposure.clientOf(sf);
      if (where === "direct") {
        const f = baseFinding("BK009", cx.loc(sorted[0].node), null);
        f.notes.push(`This file is browser code ("use client"): anyone who opens the page can read the key and call the provider directly.`, ...said);
        add(f);
      } else if (where) {
        const f = baseFinding("BK009", cx.loc(sorted[0].node), null);
        f.confidence = "possible";
        f.notes.push(`${cx.rel(where.via.getSourceFile().fileName)} is browser code, or is imported by it, and imports this file, so the file ships to the browser.`, ...said);
        const group = { key: `browser:${f.location.file}`, declare: null, name: `browser bundle of ${f.location.file}`, at: null };
        f.review.push(look(cx.loc(where.via), `This import, in browser code ("use client" or a file it pulls in), puts ${f.location.file} in the browser bundle.`, group));
        f.review.push(look(f.location, "Check whether this client or key is used in the browser. If it only runs on the server, accept this finding with that reason.", group));
        add(f);
      } else {
        for (const x of sorted) {
          const f = baseFinding("BK009", cx.loc(x.node), null);
          f.confidence = "possible";
          f.notes.push(`Line ${f.location.line} ${x.why}. No browser code the scanner found imports this file.`);
          f.review.push(look(f.location, `This line ${x.why}, but no browser code the scanner found imports the file. Check whether browser code uses it; if not, accept this finding and rename the variable without NEXT_PUBLIC_ (or drop the flag).`, null, short(x.node.getText())));
          add(f);
        }
      }
    });
  }

  for (const p of cx.pathLimitHit) {
    skip({ kind: "path-limit-reached", ...cx.loc(p.node), detail: "More paths reach this call than the scanner follows; only the first ones were checked." });
  }
  for (const [name, affects] of missing) {
    skip({
      kind: "package-not-installed",
      package: name,
      affects: affects.sort(byLoc),
      detail: affects.length
        ? `Not installed. Calls that needed its types were matched by name only and are reported at lower confidence.`
        : `Not installed. Calls into it were traced from the imports in the source; none needed its types, so confidence is unchanged.`,
    });
  }

  // ---------- the model, when the call does not name it ----------
  // Tried in order: the .bankrupt.json "model", then model ids named in the code, then in
  // env example files. The provider (the SDK, the AI SDK factory, or a fixed gateway
  // prefix such as `openai/${id}`) filters each list; with nothing found, cost.mjs prices the
  // range of that provider's models. Only text-generation calls with no endpoint of their own.
  const prices = opts.prices ?? loadPrices(opts.pricesDir);
  const priceProvider = new Map(prices.prices.map((e) => [e.model, e.provider]));
  // "gpt-6-luna", "openai/gpt-6-luna", "openrouter:anthropic/claude-x", "xai/grok-9-fast" -> { id, provider }
  const asModel = (s) => {
    if (typeof s !== "string" || s.length > 100 || /\s/.test(s)) return null;
    const parts = s.split(":");
    for (let i = 0; i < parts.length; i++) {
      const t = parts.slice(i).join(":");
      const slash = t.indexOf("/");
      const [p, m] = slash > 0 ? [t.slice(0, slash), t.slice(slash + 1)] : [null, t];
      const hit = rules.models.find((x) => x.id === m || x.aliases?.includes(m));
      if (hit) return { id: hit.id, provider: hit.provider };
      if (priceProvider.has(m)) return { id: m, provider: priceProvider.get(m) };
      if (p && rules.gatewayProviders.has(p) && /^[a-z][\w.-]*[-.][\w.-]+$/i.test(m)) return { id: t, provider: p };
    }
    return null;
  };
  let codeModels = null;
  const namedInCode = () => {
    if (!codeModels) {
      codeModels = new Map();
      for (const sf of sourceFiles) walk(sf, (n) => {
        if (!(ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) || ts.isImportDeclaration(n.parent) || ts.isExportDeclaration(n.parent)) return;
        const m = asModel(n.text);
        if (m && !codeModels.has(m.id)) codeModels.set(m.id, { ...m, ...cx.loc(n) });
      });
    }
    return codeModels;
  };
  let envModels = null;
  const namedInEnvExamples = () => {
    if (!envModels) {
      envModels = new Map();
      const names = readdirSync(root).filter((n) => /env/i.test(n) && /example|sample|template/i.test(n) && !/\.(m?[jt]sx?|json|md)$/i.test(n)).sort();
      for (const name of names) {
        let lines = [];
        try {
          lines = readFileSync(join(root, name), "utf8").split(/\r?\n/);
        } catch {}
        lines.forEach((line, i) => {
          const v = line.match(/^\s*#?\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/)?.[1];
          for (const tok of v ? v.split(/[\s,;"'`]+/) : []) {
            const m = asModel(tok);
            if (m && !envModels.has(m.id)) envModels.set(m.id, { ...m, file: name, line: i + 1 });
          }
        });
      }
    }
    return envModels;
  };
  const modelHint = (p) => {
    if (p.model || p.endpoint || p.rule.output_cap === null) return null;
    const provider = paid.providerOf(p);
    const fits = (m) => !provider || !m.provider || m.provider === provider;
    const pick = (map) => [...map.values()].filter(fits).sort((a, b) => a.id.localeCompare(b.id));
    // The user's own setting comes first: model ids in the code may be old defaults or test strings.
    const set = config.model && (asModel(config.model) ?? { id: config.model, provider: null });
    if (set && fits(set)) return { provider, from: "config", candidates: [{ ...set, file: ".bankrupt.json", line: null }] };
    const code = pick(namedInCode());
    if (code.length) return { provider, from: "code", candidates: code };
    const env = pick(namedInEnvExamples());
    if (env.length) return { provider, from: "env-example", candidates: env };
    return { provider, from: provider ? "provider-range" : null, candidates: [] };
  };

  // ---------- inventory and report ----------
  const seenDoor = new Set();
  const entries = [];
  for (const d of doors) {
    if (seenDoor.has(d.key)) continue;
    seenDoor.add(d.key);
    const h = d.steps.find((s) => s.kind === "handler");
    entries.push({ kind: d.kind, method: d.method, route: d.route, location: d.location, handler: h ? cx.loc(h.fn) : null, mounted: d.mounted ?? null });
  }

  const capSummary = (p) => {
    const c = capFor(p);
    if (!c) return null;
    const at = c.cap.node ? cx.loc(c.cap.node) : null;
    return { status: c.status, value: c.status === "const" ? c.cap.value : null, expr: c.cap.expr ? c.cap.expr.getText() : null, some_branches: c.someBranches, file: at?.file ?? null, line: at?.line ?? null };
  };

  const guardItems = new Map();
  const addGuard = (d) => {
    if (!d || d.via) return;
    const location = cx.loc(d.node);
    const k = locKey(location);
    if (guardItems.has(k)) return;
    const kc = d.key ? (typeof d.key.class === "string" ? d.key.class : "unknown") : null;
    guardItems.set(k, { type: d.type, library: d.library, check: d.check, location, key: kc, key_location: d.key?.location ?? null });
  };
  for (const sf of sourceFiles) {
    isolate(fileOf(sf), "listing guards", () => walk(sf, (n) => {
      if (!ts.isCallExpression(n)) return;
      addGuard(guards.guardAtCall(n));
      addGuard(guards.guardAtMiddleware(n));
    }));
  }

  const sortSkipped = (a, b) =>
    a.kind.localeCompare(b.kind) || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0) ||
    (a.package ?? "").localeCompare(b.package ?? "") || (a.detail ?? "").localeCompare(b.detail ?? "");
  const dedupe = (list) => [...new Map(list.map((s) => [JSON.stringify(s), s])).values()];

  const sortedFindings = () => {
    const list = [...findings.values()].sort(
      (a, b) => byLoc(a.location, b.location) || a.rule.localeCompare(b.rule) || (a.entry && b.entry ? byLoc(a.entry, b.entry) : a.entry ? -1 : b.entry ? 1 : 0),
    );
    // One line can hold two questions (who pays, and the cap): keep one entry per line and question.
    for (const f of list) f.review = [...new Map(f.review.map((x) => [`${locKey(x)}|${x.group?.key ?? x.what}`, x])).values()];
    return list;
  };
  // Who pays, undecided: every finding on such a call depends on one review item at the key.
  const payerReview = new Map(); // paid call file:line -> its who-pays group
  for (const [p, w] of payer) {
    if (w.who !== "review") continue;
    payerReview.set(locKey(cx.loc(p.node)), { w, group: { key: `payer:${locKey(w.location)}`, ref: `payer:${locKey(w.location)}`, declare: null, name: `who pays: API key ${w.value}`, at: paid.apiKeySetting(p).value } });
  }
  const callsOf = (f) => [f.location, ...(f.calls ?? [])].map(locKey);
  const askWhoPays = () => {
    if (payerReview.size) for (const f of findings.values()) {
      for (const k of new Set(callsOf(f))) {
        const r = payerReview.get(k);
        if (r && !f.review.some((x) => x.group?.key === r.group.key)) f.review.push(look(r.w.location, `${r.w.why} If each user's own key pays for the call, write it in .bankrupt.json "user_pays"; if your key pays, write it in "not_guards" and the findings stand.`, r.group));
      }
    }
  };
  askWhoPays();
  let finalFindings = sortedFindings();
  const keyOf = (x) => x.group?.key ?? `at:${locKey(x)}`;

  // R9: review items found not to be guards, recorded in .bankrupt.json "not_guards" by their
  // ref (the function to declare, or the item's line) or by one of their lines. Their lines
  // leave every finding behind them; a finding left with none is confirmed.
  const anchors = new Map();
  const findAnchors = () => {
    anchors.clear();
    for (const f of finalFindings) {
      for (const x of f.review) {
        const k = keyOf(x);
        const loc = x.group?.at ? cx.loc(x.group.at) : { file: x.file, line: x.line };
        const cur = anchors.get(k);
        if (!cur || (!x.group?.at && byLoc(loc, cur.at) < 0)) anchors.set(k, { ref: x.group?.ref ?? null, declare: x.group?.declare ?? null, at: loc, name: x.group?.name ?? x.name ?? null });
      }
    }
  };
  findAnchors();
  // A who-pays item has its own ref ("payer:file:line"): its line can hold another question too.
  const refOf = (a) => a.ref ?? a.declare ?? locKey(a.at);
  // The review items a ref names: by the item's ref, its anchor line, or one of its lines.
  const keysFor = (ref) => {
    const keys = [...anchors].filter(([, a]) => refOf(a) === ref || locKey(a.at) === ref).map(([k]) => k);
    for (const f of finalFindings) for (const x of f.review) if (locKey(x) === ref) keys.push(keyOf(x));
    return [...new Set(keys)];
  };
  // Coverage settled by review: "reachable" (users can trigger the calls: they count as linked and
  // their findings stand) or "unreachable" (no user can: their findings are accepted). Each names a
  // review item about calls no entry point reaches, or one such call by its file:line. A "reachable"
  // decision names the route that reaches the calls; without one the scan stays incomplete.
  const unlinkedCalls = live.filter((p) => !reachedFrom.has(p) && !inBrowser.has(p)).map((p) => ({ p, key: unlinkedGroup(p.node).key, at: locKey(cx.loc(p.node)) }));
  const unlinkedKeys = new Set(unlinkedCalls.map((u) => u.key));
  const uncalledAt = new Map(); // file:line of a paid call in a function nothing calls -> { name, loc }
  for (const u of unlinkedCalls) {
    const n = uncalledName(u.p);
    if (n) uncalledAt.set(u.at, { name: n, loc: cx.loc(u.p.node) });
  }
  const reach = new Map(); // paid call -> { users, entry, doors }
  const reachKeys = []; // [review item key, entry] decided reachable
  const unreachableKeys = new Map();
  const decidedAt = new Map(); // paid call file:line -> { users, e }, a decision on that call alone
  // "app/api/x/route.ts#POST", "actions/x.ts#generate", the entry's "file:line", or the route as the report shows it.
  const doorsNamed = (e, i) => {
    const hash = e.route.lastIndexOf("#");
    const [file, name] = hash > 0 ? [e.route.slice(0, hash), e.route.slice(hash + 1)] : [null, null];
    const hits = doors.filter((d) => d.kind !== "proxy" && (locKey(d.location) === e.route || d.route === e.route ||
      (file && d.location.file === file && (d.method === name || d.route === `server function ${name}` || (name === "default" && (d.kind === "page" || d.kind === "pages-api"))))));
    const found = [...new Map(hits.map((d) => [d.key, d])).values()];
    if (!found.length) skip({ kind: "config-error", file: ".bankrupt.json", detail: `.bankrupt.json reachable[${i}] route ${e.route} matches no entry point the scanner found; its calls count as reachable with no route named.` });
    return found;
  };
  for (const [list, users, name] of [[config.reachable, true, "reachable"], [config.unreachable, false, "unreachable"]]) {
    list.forEach((e, i) => {
      let keys = keysFor(e.ref).filter((k) => unlinkedKeys.has(k));
      let calls = unlinkedCalls.filter((u) => keys.includes(u.key) || u.at === e.ref);
      // "lib/ai.ts:4" names one call: when its group (the file, a class) holds other calls, the decision is that call's only.
      const one = unlinkedCalls.filter((u) => u.at === e.ref);
      if (one.length && calls.length > one.length) {
        calls = one;
        keys = [];
        for (const u of one) decidedAt.set(u.at, { users, e });
      }
      if (!calls.length) skip({ kind: "config-error", file: ".bankrupt.json", detail: `.bankrupt.json ${name}[${i}] (${e.ref}) matches no review item or unlinked paid call that no entry point reaches; it may be stale.` });
      // A call in a function nothing calls is not linked by a "reachable" decision: its findings stay needs-review.
      if (users) {
        for (const u of calls.filter((x) => uncalledAt.has(x.at))) skip({ kind: "uncalled", ...uncalledAt.get(u.at).loc, detail: `.bankrupt.json reachable[${i}] (${e.ref}) covers this call, but nothing in the scanned code calls ${uncalledAt.get(u.at).name}, which holds it: the decision does not apply to it.` });
        calls = calls.filter((x) => !uncalledAt.has(x.at));
      }
      const named = users && e.route && calls.length ? doorsNamed(e, i) : [];
      for (const u of calls) if (!reach.has(u.p)) reach.set(u.p, { users, entry: e, doors: named });
      for (const k of keys) {
        if (users) reachKeys.push([k, e]);
        if (!users && !unreachableKeys.has(k)) unreachableKeys.set(k, e);
      }
    });
  }
  for (const [p, v] of reach) if (v.doors.length) linkByReview(p, v);
  askWhoPays(); // the findings a linked route adds ask who pays too
  finalFindings = sortedFindings();
  findAnchors();

  const notGuard = new Map();
  config.notGuards.forEach((ng, i) => {
    const keys = keysFor(ng.ref);
    if (!keys.length) skip({ kind: "config-error", file: ".bankrupt.json", detail: `.bankrupt.json not_guards[${i}] (${ng.ref}) matches no review item; it may be stale.` });
    for (const k of keys) if (!notGuard.has(k)) notGuard.set(k, { ...ng, note: `is not a guard (.bankrupt.json "not_guards"${ng.decided_by ? `, decided by: ${ng.decided_by}` : ""})` });
  });
  for (const [k, e] of reachKeys) if (!notGuard.has(k)) notGuard.set(k, { ...e, note: `is reachable by users (.bankrupt.json "reachable"${e.decided_by ? `, decided by: ${e.decided_by}` : ""})` });

  // A paid call the scanner could not link, decided reachable through a named route: the scanner checks
  // that route itself, as for a traced path. The end of the handler stands in for the call, so a guard
  // counts when it runs on every path through the handler. A guard elsewhere in code the route reaches
  // (REVIEW_DEPTH calls deep) may or may not run before the call: it is left for review.
  function linkByReview(p, v) {
    const at = cx.loc(p.node);
    for (const door of v.doors) {
      isolate(door.location, `checking ${door.route} for a call linked by review`, () => walkDoor(door, (step, before, beforeReview) => {
        if (step.kind !== "handler") return;
        const fn = step.fn;
        const end = fn.body && ts.isBlock(fn.body) ? fn.body.statements.at(-1) ?? fn.body : fn.body;
        if (!end) return;
        const own = guards.guardsBefore(fn, end);
        const counted = new Set([...own.auth.effective, ...own.rate.effective].map((d) => d.node));
        const elsewhere = [];
        const seen = new Set();
        let level = [fn];
        for (let depth = 0; depth <= REVIEW_DEPTH && level.length; depth++) {
          const next = [];
          for (const f of level) {
            if (seen.has(f)) continue;
            seen.add(f);
            for (const c of flow.callsIn(f)) {
              const d = !counted.has(c) && guards.guardAtCall(c);
              if (d) elsewhere.push({ node: c, group: guards.identityOf(c), what: `A ${d.type === "auth" ? "sign-in check" : d.type === "operator" ? "secret check" : "limit"} runs in code ${door.route} reaches, but the path from the route to the paid call was linked by review, not traced, so the scanner cannot tell whether it runs before the call. Check whether it does.` });
              next.push(...flow.callTargets(c));
            }
          }
          level = next;
        }
        if (!reachedFrom.has(p)) reviewDoors.set(p, [...(reviewDoors.get(p) ?? []), door]);
        evaluatePath(door, before, [...beforeReview, ...elsewhere], { paid: p, hops: [{ fn, call: end }] }, door.mounted === false ? "likely" : "traced", null, v.entry);
      }));
    }
    // The output cap and loop findings of the call take the first named route.
    const first = v.doors[0];
    for (const f of findings.values()) {
      if (f.entry || !(f.rule === "BK005" ? locKey(f.location) === locKey(at) : f.calls.some((c) => locKey(c) === locKey(at)))) continue;
      f.entry = entryOf(first);
      f.path = [{ file: first.location.file, line: first.location.line }, f.location];
      f.linked_by_review = true;
      f.notes = [...f.notes.filter((n) => !/^No door the scanner found reaches this/.test(n)), linkNote(first, v.entry)];
    }
  }
  for (const f of finalFindings) {
    // A call decided reachable by its own file:line: the "who can trigger it" lines of its findings are answered.
    const own = callsOf(f).map((c) => decidedAt.get(c)).find((d) => d?.users);
    const answered = (x) => notGuard.has(keyOf(x)) || (own && reachLines.has(x));
    const gone = f.review.filter(answered);
    if (!gone.length) continue;
    f.review = f.review.filter((x) => !answered(x));
    for (const k of new Set(gone.filter((x) => notGuard.has(keyOf(x))).map(keyOf))) {
      const ng = notGuard.get(k);
      f.notes.push(`Reviewed: ${anchors.get(k).name ?? ng.ref} (${ng.ref}) ${ng.note}: ${ng.reason}`);
    }
    if (own && gone.some((x) => !notGuard.has(keyOf(x)))) f.notes.push(`Reviewed: ${own.e.ref} is reachable by users (.bankrupt.json "reachable"${own.e.decided_by ? `, decided by: ${own.e.decided_by}` : ""}): ${own.e.reason}`);
    if (!f.review.length) f.confidence = "reviewed";
  }

  // confirmed: traced end to end with nothing on the path that could be a guard the rules do not know.
  for (const f of finalFindings) {
    // A paid call in a function nothing calls is never confirmed, whatever was decided about it.
    const uncalled = !f.review.length && callsOf(f).map((k) => uncalledAt.get(k)).find(Boolean);
    if (uncalled) f.review.push(look(uncalled.loc, `Nothing in the scanned code calls ${uncalled.name}, the function that holds this paid call, so no route can reach it. If nothing outside this code runs it, decide this call unreachable by its file:line; a "reachable" decision does not apply to it.`, null, uncalled.name));
    if (f.confidence !== "traced" && f.confidence !== "reviewed" && !f.review.length) f.review.push(look(f.location, "The scanner could not trace this finding end to end. Check the code at this line.", null, `untraced path to ${f.location.file}`));
    f.tier = f.review.length ? "needs-review" : "confirmed";
  }
  let confirmed = finalFindings.filter((f) => f.tier === "confirmed");
  // A missing or too-high output cap matters when a user can repeat the call without limit:
  // BK005 is High only on a call with a confirmed BK001 or BK002; elsewhere it is Low, worth tightening.
  const unlimitedCall = new Set(confirmed.filter((f) => f.rule === "BK001" || f.rule === "BK002").map((f) => locKey(f.location)));
  for (const f of finalFindings) {
    if (f.rule !== "BK005" || unlimitedCall.has(locKey(f.location))) continue;
    f.severity = "Low";
    f.notes.push("No path without a per-user limit to this call was confirmed, so one user cannot repeat it without limit. Worth tightening; it does not raise the verdict.");
  }

  // R7: findings accepted in .bankrupt.json "accepted" are listed apart, with their reason,
  // and count nowhere else: not in the findings, the stats, the verdict or the headline.
  const accepted = [];
  config.accepted.forEach((a, i) => {
    const hits = finalFindings.filter((f) => f.rule === a.rule && locKey(f.location) === a.at && (!a.route || f.entry?.route === a.route));
    if (!hits.length) skip({ kind: "config-error", file: ".bankrupt.json", detail: `.bankrupt.json accepted[${i}] (${a.rule} at ${a.at}${a.route ? `, ${a.route}` : ""}) matches no finding; it may be stale.` });
    for (const f of hits) {
      finalFindings.splice(finalFindings.indexOf(f), 1);
      accepted.push({ rule: f.rule, title: f.title, severity: f.severity, tier: f.tier, location: f.location, entry: f.entry, reason: `${a.reason}${a.decided_by ? ` (decided by: ${a.decided_by})` : ""}` });
    }
  });
  // "user_pays": the calls of a who-pays item (or one call by its file:line) are paid with the user's own key.
  const userPaysCalls = new Set();
  config.userPays.forEach((u, i) => {
    const keys = keysFor(u.ref).filter((k) => k.startsWith("payer:"));
    const calls = [...payerReview].filter(([at, r]) => keys.includes(r.group.key) || at === u.ref).map(([at]) => at);
    if (!calls.length && paidCalls.some((p) => locKey(cx.loc(p.node)) === u.ref)) calls.push(u.ref);
    if (!calls.length) return void skip({ kind: "config-error", file: ".bankrupt.json", detail: `.bankrupt.json user_pays[${i}] (${u.ref}) matches no who-pays review item or paid call; it may be stale.` });
    for (const at of calls) userPaysCalls.add(at);
    for (const f of [...finalFindings]) {
      if (!callsOf(f).some((c) => calls.includes(c))) continue;
      finalFindings.splice(finalFindings.indexOf(f), 1);
      accepted.push({ rule: f.rule, title: f.title, severity: f.severity, tier: f.tier, location: f.location, entry: f.entry, reason: `paid with the user's own API key: ${u.reason}${u.decided_by ? ` (decided by: ${u.decided_by})` : ""}` });
    }
  });
  const unreachableAt = new Map([...reach].filter(([, v]) => !v.users).map(([p, v]) => [locKey(cx.loc(p.node)), v.entry]));
  for (const f of [...finalFindings]) {
    const e = f.review.map((x) => unreachableKeys.get(keyOf(x))).find(Boolean) ?? (!f.entry && unreachableAt.get(locKey(f.location)));
    if (!e) continue;
    finalFindings.splice(finalFindings.indexOf(f), 1);
    accepted.push({ rule: f.rule, title: f.title, severity: f.severity, tier: f.tier, location: f.location, entry: f.entry, reason: `not reachable by users: ${e.reason}${e.decided_by ? ` (decided by: ${e.decided_by})` : ""}` });
  }
  confirmed = confirmed.filter((f) => finalFindings.includes(f));

  // ---------- review items: needs-review lines grouped by root cause ----------
  // One item per function, client or package that many findings depend on, so a single
  // declaration in .bankrupt.json or one agent review resolves all of them.
  // Ids follow the order the text report shows: confirmed by severity, then needs-review, each in file order.
  [...confirmed.sort((a, b) => SEV[b.severity] - SEV[a.severity]), ...finalFindings.filter((f) => f.tier !== "confirmed")].forEach((f, i) => (f.id = `F${i + 1}`));
  const groups = new Map();
  for (const f of finalFindings) {
    for (const x of f.review) {
      const k = keyOf(x);
      if (!groups.has(k)) groups.set(k, { key: k, group: x.group, name: x.group?.name ?? x.name ?? null, look: new Map(), findings: new Set(), routes: new Set() });
      const g = groups.get(k);
      if (!g.look.has(locKey(x))) g.look.set(locKey(x), { file: x.file, line: x.line, what: x.what });
      g.findings.add(f);
      if (f.entry) g.routes.add(`${locKey(f.entry)} ${f.entry.route}`);
    }
  }
  const review_items = [...groups.values()]
    .sort((a, b) => b.findings.size - a.findings.size || b.routes.size - a.routes.size || a.key.localeCompare(b.key))
    .map((g, i) => {
      const look_at = [...g.look.values()].sort(byLoc);
      const at = g.group?.at ? cx.loc(g.group.at) : look_at[0];
      const n = g.findings.size;
      const many = `${n} finding${n === 1 ? "" : "s"} ${g.routes.size ? `on ${g.routes.size} route${g.routes.size === 1 ? "" : "s"}` : "that no route reaches"}`;
      const what = g.group?.name
        ? `${many} ${n === 1 ? "depends" : "depend"} on ${g.group.name}. Read the lines under look_at.${g.group.declare ? ` If it checks sign-in or limits each user, declare it in .bankrupt.json "guards" as "${g.group.declare}"; if not, the findings stand.` : ""}`
        : `${many} ${n === 1 ? "depends" : "depend"} on the ${look_at.length === 1 ? "line" : "lines"} under look_at.`; // the line's own sentence stays in look_at, never repeated here
      const declare = g.group?.declare ?? null;
      return { id: `R${i + 1}`, key: g.key, function: g.name ?? at.file, ref: g.group?.ref ?? declare ?? `${at.file}:${at.line}`, declare, file: at.file, line: at.line, what, look_at, findings: [...g.findings].map((f) => f.id), routes: g.routes.size };
    });
  const itemOf = new Map(review_items.map((x) => [x.key, x.id]));
  for (const it of review_items) delete it.key;
  for (const f of finalFindings) f.review = f.review.map((x) => ({ file: x.file, line: x.line, what: x.what, item: itemOf.get(keyOf(x)) }));
  const inventory = {
    entries: entries.sort((a, b) => byLoc(a.location, b.location) || a.route.localeCompare(b.route)),
    paid_calls: live
      .map((p) => ({
        service: p.rule.service,
        call: p.rule.id,
        location: cx.loc(p.node),
        config_location: p.ctor ? cx.loc(p.ctor) : null,
        model: p.model?.id ?? null,
        model_max_output_tokens: p.model?.max_output_tokens ?? null,
        provider: p.model?.provider ?? paid.providerOf(p),
        model_hint: modelHint(p),
        output_cap: capSummary(p),
        retries: retriesOf(p),
        endpoint: p.endpoint ?? null,
        identified: p.via,
        reached_from: [...(reachedFrom.get(p)?.values() ?? [])].map((x) => ({ file: x.door.location.file, line: x.door.location.line })).sort(byLoc),
        in_browser: inBrowser.has(p),
        app_retry: appRetry.get(p) ?? null,
        // Where the function holding an unlinked call is used, for the reachability review.
        references: reachedFrom.has(p) || inBrowser.has(p) ? [] : (referencesOf(p.node)?.refs ?? []).map((r) => ({ ...r.loc, what: r.what })),
        review: reach.has(p) ? (reach.get(p).users ? "reachable" : "unreachable") : null, // .bankrupt.json decision on an unlinked call
        review_entries: reviewDoors.has(p) ? [...new Map(reviewDoors.get(p).map((d) => [d.key, { file: d.location.file, line: d.location.line, route: d.route }])).values()] : undefined,
      }))
      .sort((a, b) => byLoc(a.location, b.location)),
    loops: allLoops
      .map((l) => ({ kind: l.kind, location: cx.loc(l.node), bounded: l.bounded, bound: l.bound ?? null, retry: l.retry ?? null, calls: [...new Map(l.calls.map((c) => [locKey(cx.loc(c)), cx.loc(c)])).values()].sort(byLoc) }))
      .sort((a, b) => byLoc(a.location, b.location)),
    guards: [...guardItems.values()].sort((a, b) => byLoc(a.location, b.location)),
  };
  for (const pc of inventory.paid_calls) pc.reached_from = [...new Map(pc.reached_from.map((l) => [locKey(l), l])).values()];

  const linkedByReview = [...reach.keys()].filter((p) => reviewDoors.has(p)).length;
  const reachableNoRoute = [...reach.entries()].filter(([p, v]) => v.users && !reviewDoors.has(p)).length;
  const notReachable = [...reach.values()].filter((v) => !v.users).length;
  const inBrowserCount = inventory.paid_calls.filter((pc) => pc.in_browser && !pc.reached_from.length).length; // a route reaching it already counts it as linked
  const linked = inventory.paid_calls.filter((pc) => pc.reached_from.length).length + linkedByReview;
  const unlinked = inventory.paid_calls.length - linked - reachableNoRoute - notReachable - inBrowserCount;
  const skippedFiles = { unsupported: files.unsupported.length, ignored: files.ignoredFiles, too_large: files.tooLarge.length, over_limit: files.notScanned };
  const mostUnlinked = (unlinked + reachableNoRoute) * 2 > inventory.paid_calls.length - notReachable - inBrowserCount;
  const notReadCode = [...unread.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const unreadPaid = notReadCode.filter((x) => x.paid_sdk?.length);
  const noCode = sourceFiles.length === 0;
  const incomplete = noCode || mostUnlinked || reachableNoRoute > 0 || unreadPaid.length > 0;
  // Which routes were checked: those that reach a paid call (sign-in and limits checked on the way), those
  // that reach none, and those whose handler the scanner could not read (proxy.ts is not a route).
  const toPaid = new Set([...reachedFrom.values()].flatMap((m) => [...m.keys()]));
  for (const ds of reviewDoors.values()) for (const d of ds) toPaid.add(d.key);
  const routeEntries = inventory.entries.filter((e) => e.kind !== "proxy");
  const notRead = routeEntries.filter((e) => !e.handler && !toPaid.has(locKey(e.location)));
  const calls = (n) => `${n} paid call${n === 1 ? "" : "s"}`;
  const languages = [...new Set(files.unsupported.map((u) => u.language))];
  const why = [
    noCode ? `No JavaScript or TypeScript files were found to scan${languages.length ? `; the project has ${languages.join(", ")} files, which are not scanned yet` : ""}. Scan the folder that holds the app's package.json.` : null,
    mostUnlinked ? `${unlinked + reachableNoRoute} of ${inventory.paid_calls.length} paid calls are not linked to any entry point the scanner found, so who can trigger them is unknown. Findings on those calls are listed as needs-review.` : null,
    reachableNoRoute ? `${calls(reachableNoRoute)} decided reachable with no route named, so the scanner could not check sign-in or limits on the way to ${reachableNoRoute === 1 ? "it" : "them"}. Name the route in .bankrupt.json "reachable".` : null,
    unreadPaid.length ? `${unreadPaid.length} local package${unreadPaid.length === 1 ? " that uses" : "s that use"} a paid SDK could not be read: ${unreadPaid.map((x) => x.name).join(", ")}. Paid calls in ${unreadPaid.length === 1 ? "it" : "them"} were not checked.` : null,
  ].filter(Boolean);
  const coverage = {
    paid_calls: inventory.paid_calls.length,
    linked,
    linked_by_review: linkedByReview,
    not_reachable: notReachable,
    in_browser: inBrowserCount,
    unlinked,
    reachable_no_route: reachableNoRoute,
    user_key: skipped.filter((x) => x.kind === "user-key").length,
    user_pays: userPaysCalls.size,
    routes: {
      to_paid_calls: routeEntries.filter((e) => toPaid.has(locKey(e.location))).length,
      without_paid_calls: routeEntries.length - notRead.length - routeEntries.filter((e) => toPaid.has(locKey(e.location))).length,
      not_read: notRead.map((e) => ({ file: e.location.file, line: e.location.line, route: e.route })),
    },
    not_read_code: notReadCode,
    files_outside_root: sourceFiles.filter((sf) => rel(sf.fileName).startsWith("../")).length,
    files_scanned: sourceFiles.length,
    files_skipped: Object.values(skippedFiles).reduce((a, b) => a + b, 0),
    skipped_files: skippedFiles,
    incomplete,
    note: incomplete ? `The scan is incomplete: ${why.join(" ")}` : null,
  };
  const expressDoors = doors.some((d) => d.kind === "http-route");

  const missingList = [...missing.keys()].sort();
  // Workspace packages that depend on a framework the scanner reads: the folders to scan instead of the root.
  const frameworkDeps = [...(rules.next.detect?.dependencies ?? []), ...rules.express.appPatterns.map((p) => p.module)];
  const apps = workspace ? [...workspace.packages.values()]
    .filter((w) => [w.pkg.dependencies, w.pkg.devDependencies].some((d) => d && frameworkDeps.some((f) => f in d)))
    .map((w) => toPosix(relative(root, w.dir))).sort() : [];
  const frameworks = [cx.isNext ? rules.next.framework : null, expressDoors ? rules.express.framework : null].filter(Boolean);
  // Round-trip through JSON so the object equals what --json prints (no undefined), with key-shaped text redacted.
  const report = JSON.parse(JSON.stringify({
    schema: SCHEMA,
    scanner: { version: VERSION, parser: PARSER },
    project: pkg.name,
    frameworks,
    packages: {
      installed: missingList.length === 0,
      missing: missingList,
      note: missingList.length
        ? `${missingList.length} package${missingList.length === 1 ? "" : "s"} not installed in node_modules, so results may be incomplete: run npm install (or npm ci) and scan again.`
        : null,
    },
    notes: [
      expressDoors ? rules.express.experimental : null,
      // Why no entry point was found, when the folder says why: no package.json, or a workspace root.
      !pkg.found && !pkg.error && sourceFiles.length ? "No package.json in this folder, so the framework could not be detected and no entry points were found. Scan the folder that holds the app's package.json." : null,
      workspace?.dir === root && !inventory.entries.length && apps.length
        ? `This is a workspace root; entry points are found in the scanned app only. Scan an app's folder instead: ${apps.slice(0, 3).join(", ")}${apps.length > 3 ? ", ..." : ""}.`
        : null,
    ].filter(Boolean),
    coverage,
    looked_for: rules.services.map((s) => ({ service: s.service, name: s.name, package: s.package, calls: s.calls.map((c) => c.id) })),
    findings: finalFindings,
    accepted,
    review_items,
    inventory,
    skipped: dedupe(skipped).sort(sortSkipped),
    stats: {
      files: sourceFiles.length,
      entries: inventory.entries.length,
      paid_calls: inventory.paid_calls.length,
      loops: inventory.loops.length,
      findings: finalFindings.length,
      confirmed: confirmed.length,
      needs_review: finalFindings.length - confirmed.length,
      accepted: accepted.length,
      review_items: review_items.length,
      severity: Object.fromEntries(Object.keys(SEV).map((k) => [k, confirmed.filter((f) => f.severity === k).length])),
    },
  }, (_, v) => (typeof v === "string" ? redact(v) : v)));
  // Pricing is the one step that depends on a date: the prices in effect on opts.date (default today).
  return addCosts(report, { prices, rules, config, date: opts.date ?? today() });
}

// Code quoted in the report (a cap expression, a guard's test) can hold a key literal: never print it.
// A key is random, so it has a digit: a file name of plain words after "sk-" is left alone.
// shortcut: known provider key shapes only, not every high-entropy string; add a shape when a provider adds one.
const KEY_SHAPES = /\b(sk-(?:proj-|ant-(?:api\d+-)?|or-v1-|svcacct-)?|AIza|xai-|gsk_|hf_|r8_|pplx-|github_pat_|gh[pousr]_)(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
export const redact = (s) => s.replace(KEY_SHAPES, (m, prefix) => `${prefix ?? m.slice(0, 4)}[REDACTED]`);
const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
