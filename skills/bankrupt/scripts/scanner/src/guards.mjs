// Guards on a path (S8): sign-in checks and rate limits, from rules/guards. A guard
// counts only if it runs before the paid call and actually stops the request: a
// throwing check that is awaited and not swallowed, or a result that is tested and
// leads to a return, throw or redirect.
import { isBuiltin } from "node:module";
import { enclosingFunction, functionName as nameOf, isFunctionLike, propName, skipOuter, ts } from "./parser.mjs";
import { matchAny, matchPrefix, returnsOf } from "./values.mjs";

const RANK = { user: 4, ip: 3, client: 2, unknown: 1 };

export function createGuards(cx, values, flow) {
  const { rules } = cx;
  const callMemo = new Map();
  const summaryMemo = new Map();
  const mwMemo = new Map();
  const authValuePatterns = rules.auth.flatMap((g) => g.value);
  const all = [...rules.auth, ...rules.rateLimit];

  // ---------- recognising guards ----------

  function guardAtCall(call) {
    if (callMemo.has(call)) return callMemo.get(call);
    callMemo.set(call, null);
    let d = null;
    if (ts.isCallExpression(call)) {
      const chain = values.origin(call.expression);
      const g = all.find((x) => x.callee.length && matchAny(chain, x.callee));
      d = declaredGuard(call, chain);
      // jwt.verify(token, key, callback) hands the error to the callback and throws nothing.
      const reportsToCallback = g?.check === "throws" && g.callback_reports && call.arguments.some((a) => isFunctionLike(skipOuter(a)) || values.resolveFunction(a));
      if (!d && g && !reportsToCallback && (!g.requires_rule.length || hasRequiredRule(g, chain))) {
        d = { type: g.type, library: g.library, check: g.check, await: g.await, node: call, key: null, limit: g.limit };
        if (g.type === "rate") d.key = keyOf(g, call, chain);
      } else if (!d) {
        const fn = values.resolveFunction(call.expression);
        const s = fn && summary(fn);
        if (s) d = { ...s, node: call, via: fn, key: s.key && mapParamKey(s.key, call) };
      }
    }
    callMemo.set(call, d);
    return d;
  }

  // A function the user named in .bankrupt.json "guards": "file#name" or "package#name".
  function declaredGuard(call, chain) {
    if (!cx.config.guards.length) return null;
    const fn = values.resolveFunction(call.expression);
    const hit = fn
      ? cx.config.guards.find((g) => g.file === cx.rel(fn.getSourceFile().fileName) && g.name === nameOf(fn))
      : chain?.root?.kind === "import" && !chain.steps.length && cx.config.guards.find((g) => g.file === chain.root.module && g.name === chain.root.name);
    return hit ? declaredDesc(hit, call, "declared") : null;
  }
  // "rate" limits each user; "ip-rate" is a rate limit keyed by IP address only.
  const declaredDesc = (hit, node, check) => ({
    type: hit.type === "auth" || hit.type === "operator" ? hit.type : "rate", library: `${hit.text} (declared in .bankrupt.json)`, check, node,
    key: hit.type === "auth" || hit.type === "operator" ? null : { class: hit.type === "ip-rate" ? "ip" : "user", location: null },
  });

  // checkBotId().catch(() => null) is named after checkBotId, the call it settles.
  const calleeName = (c) => {
    const e = skipOuter(c.expression, { await: false });
    if (ts.isPropertyAccessExpression(e) && ["catch", "then", "finally"].includes(e.name.text) && ts.isCallExpression(skipOuter(e.expression, { await: false }))) return calleeName(skipOuter(e.expression, { await: false }));
    return ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : "a call";
  };

  // Express middleware values: rateLimit({...}), passport.authenticate(...).
  function guardAtMiddleware(expr) {
    const chain = values.origin(expr);
    const g = all.find((x) => x.middleware.length && matchAny(chain, x.middleware));
    if (!g) return null;
    const def = values.definingExpr(expr);
    const node = def && ts.isCallExpression(def) ? def : skipOuter(expr);
    const d = { type: g.type, library: g.library, check: "middleware", node, key: null, limit: g.limit };
    if (g.type === "rate") d.key = keyOf(g, node, chain);
    return d;
  }

  function hasRequiredRule(g, chain) {
    const make = chain.steps.find((s) => s.kind === "call" && s.node)?.node;
    const cfg = make && values.resolveObject(make.arguments[0]);
    const list = cfg?.props.get("rules")?.value;
    if (!list) return false;
    let found = false;
    const go = (n) => {
      if (ts.isCallExpression(n) && matchAny(values.origin(n.expression), g.requires_rule)) found = true;
      ts.forEachChild(n, go);
    };
    go(list);
    return found;
  }

  // Values bound to a call's result: const { success } = await rl.limit(id)
  // ... and const [a, session] = await Promise.all([x(), auth()]): only the matching slot.
  function boundSymbols(call) {
    const climb = (n) => {
      while (n.parent && (ts.isAwaitExpression(n.parent) || ts.isParenthesizedExpression(n.parent) || ts.isNonNullExpression(n.parent) ||
        ts.isAsExpression(n.parent) || (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n))) n = n.parent;
      return n;
    };
    let n = climb(call);
    let slot = null;
    const all = n.parent && ts.isArrayLiteralExpression(n.parent) ? flow.promiseAllOf(n.parent) : null;
    if (all) {
      slot = n.parent.elements.indexOf(n);
      n = climb(all);
    }
    const out = new Set();
    const addName = (name) => {
      if (ts.isIdentifier(name)) {
        const s = values.symbolOf(name);
        if (s) out.add(s);
      } else for (const el of name.elements) if (!ts.isOmittedExpression(el)) addName(el.name);
    };
    const p = n.parent;
    if (p && ts.isVariableDeclaration(p) && p.initializer === n) {
      if (slot === null) addName(p.name);
      else if (ts.isArrayBindingPattern(p.name) && p.name.elements[slot] && !ts.isOmittedExpression(p.name.elements[slot])) addName(p.name.elements[slot].name);
      return out;
    }
    if (slot === null && p && ts.isBinaryExpression(p) && p.right === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(p.left)) {
      const s = values.symbolOf(p.left);
      if (s) out.add(s);
    }
    return out;
  }

  // Does `cond` test the guard's result (or contain the guard call itself)?
  function refs(cond, bound, guardNode) {
    let hit = false;
    const go = (n) => {
      if (hit) return;
      if (n === guardNode) hit = true;
      else if (ts.isIdentifier(n)) {
        const s = values.symbolOf(n);
        if (s && (bound.has(s) || derivedFrom(s, bound))) hit = true;
      }
      if (!hit) ts.forEachChild(n, go);
    };
    go(cond);
    return hit;
  }

  // const user = session.user  ->  `user` is derived from `session`
  function derivedFrom(sym, bound) {
    const d = sym.valueDeclaration;
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer) return false;
    let e = skipOuter(d.initializer);
    while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isNonNullExpression(e)) e = skipOuter(e.expression);
    const s = ts.isIdentifier(e) ? values.symbolOf(e) : null;
    return !!s && bound.has(s);
  }

  const negated = (cond) => {
    const c = skipOuter(cond, { await: false });
    return ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken;
  };

  // ---------- which callers a test lets through (sign-in checks) ----------
  // `if (userId) return ...`, `if (!userId && !guest) return 401` and `if (p.length > (userId ? 4000 : 500))`
  // mention the session but do not stop every signed-out caller. ref(n): n is the check's result.
  const K = ts.SyntaxKind;
  const nullish = (n) => n.kind === K.NullKeyword || (ts.isIdentifier(n) && n.text === "undefined");
  const constant = (n) => nullish(n) || n.kind === K.TrueKeyword || n.kind === K.FalseKeyword || values.constValue(n) !== undefined;
  const falsy = (n) => nullish(n) || n.kind === K.FalseKeyword || values.constValue(n) === 0 || values.constValue(n) === "";
  // X === c, c !== X, typeof X === "undefined": { eq, c } with c the constant, or null.
  function comparison(t, ref) {
    if (!EQ.includes(t.operatorToken.kind) && !NE.includes(t.operatorToken.kind)) return null;
    const eq = EQ.includes(t.operatorToken.kind);
    for (const [x, c] of [[t.left, t.right], [t.right, t.left]]) {
      const cx_ = skipOuter(c, { await: false });
      let subject = skipOuter(x, { await: false });
      if (!constant(cx_)) continue;
      if (ts.isTypeOfExpression(subject)) {
        subject = subject.expression;
        if (values.constValue(cx_) === "undefined") return ref(subject) ? { eq, c: ts.factory.createIdentifier("undefined") } : null;
      }
      return ref(subject) ? { eq, c: cx_ } : null;
    }
    return null;
  }
  // True when the test holds for every caller the check rejects. A bare result (`if (error)`) counts only
  // when the branch refuses the caller: `if (userId) return Response.json(...)` lets signed-out callers on.
  function failsWithout(test, ref, refusing) {
    const t = skipOuter(test, { await: false });
    if (ts.isPrefixUnaryExpression(t) && t.operator === K.ExclamationToken) return holdsWith(t.operand, ref, refusing);
    if (!ts.isBinaryExpression(t)) return ref(t) && refusing();
    const k = t.operatorToken.kind;
    if (k === K.BarBarToken) return failsWithout(t.left, ref, refusing) || failsWithout(t.right, ref, refusing);
    if (k === K.AmpersandAmpersandToken) return failsWithout(t.left, ref, refusing) && failsWithout(t.right, ref, refusing);
    const c = comparison(t, ref);
    return !!c && (c.eq || !falsy(c.c)); // X === anything, X !== "admin"; not X !== null
  }
  // True only for callers the check accepts.
  function holdsWith(test, ref, refusing) {
    const t = skipOuter(test, { await: false });
    if (ts.isPrefixUnaryExpression(t) && t.operator === K.ExclamationToken) return failsWithout(t.operand, ref, refusing);
    if (!ts.isBinaryExpression(t)) return ref(t);
    const k = t.operatorToken.kind;
    if (k === K.AmpersandAmpersandToken) return holdsWith(t.left, ref, refusing) || holdsWith(t.right, ref, refusing);
    if (k === K.BarBarToken) return holdsWith(t.left, ref, refusing) && holdsWith(t.right, ref, refusing);
    const c = comparison(t, ref);
    return !!c && (c.eq ? !falsy(c.c) : falsy(c.c)); // X === "admin", X !== null
  }

  function ifsIn(fn) {
    const out = [];
    const go = (n) => {
      if (n !== fn && (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n))) return;
      if (ts.isIfStatement(n)) out.push({ test: n.expression, then: n.thenStatement, node: n, exits: flow.blockExits(n.thenStatement) });
      if (ts.isConditionalExpression(n)) out.push({ test: n.condition, then: n.whenTrue, node: n, exits: false });
      ts.forEachChild(n, go);
    };
    if (fn.body) go(fn.body);
    return out;
  }

  // Is a result-style test of `bound` (or of `guardNode`) protecting `target`?
  // mustRefuse: the way out must refuse the caller (see refuses), for code that is not a known guard.
  // signIn: the test must let through only callers with a session (holdsWith / failsWithout).
  function testedBefore(fn, target, bound, guardNode, isRef = refs, mustRefuse = false, signIn = false) {
    const ref = (n) => isRef(n, bound, guardNode);
    for (const x of ifsIn(fn)) {
      if (!isRef(x.test, bound, guardNode)) continue;
      const evaluated = !guardNode || flow.contains(x.test, guardNode) || flow.dominates(guardNode, x.node);
      if (!evaluated) continue;
      const wraps = signIn ? holdsWith(x.test, ref, () => false) : !negated(x.test);
      if (flow.contains(x.then, target) && wraps && (!mustRefuse || refusesOtherwise(x.node))) return true;
      const stops = !signIn || failsWithout(x.test, ref, () => refuses(x.then));
      if (x.exits && !flow.contains(x.then, target) && flow.dominates(x.node, target) && stops && (!mustRefuse || refuses(x.then))) return true;
    }
    return false;
  }

  // ---------- does a way out refuse the caller? ----------

  // 401/402/403/429, unauthorized(), forbidden(), or an error, message, component or
  // redirect that names sign-in or a limit (rules/guards/review.json). When a status is
  // set it alone decides: a 404 or 400 is a missing or malformed thing, not a refusal.
  function refuses(node) {
    const statuses = [];
    let hit = false;
    const words = rules.review.refuseWords;
    const named = (e) => {
      const x = e && skipOuter(e, { await: false });
      return x && (ts.isPropertyAccessExpression(x) ? x.name.text : ts.isIdentifier(x) ? x.text : "");
    };
    const go = (n) => {
      if (ts.isPropertyAssignment(n) && propName(n.name) === "status") {
        const v = values.constValue(n.initializer);
        if (typeof v === "number") statuses.push(v);
      } else if (ts.isCallExpression(n)) {
        const name = named(n.expression);
        if (["status", "sendStatus"].includes(name) && typeof values.constValue(n.arguments[0]) === "number") statuses.push(values.constValue(n.arguments[0]));
        else if (matchAny(values.origin(n.expression), rules.review.refuseExits) || (name && words.test(name))) hit = true;
      } else if (ts.isNewExpression(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
        if (words.test(named(ts.isNewExpression(n) ? n.expression : n.tagName) ?? "")) hit = true;
      } else if (ts.isStringLiteralLike(n) && words.test(n.text)) hit = true;
      else if (ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n.parent)) {
        const v = values.constValue(n);
        if (typeof v === "string" && words.test(v)) hit = true;
      }
      if (!isFunctionLike(n)) ts.forEachChild(n, go);
    };
    go(node);
    return statuses.length ? statuses.some((s) => rules.review.refuseStatus.has(s)) : hit;
  }

  // if (ok) { ...paid call } else refuse, or the first way out after the if.
  function refusesOtherwise(node) {
    if (ts.isConditionalExpression(node)) return refuses(node.whenFalse);
    if (node.elseStatement) return refuses(node.elseStatement);
    const list = node.parent && (ts.isBlock(node.parent) || ts.isSourceFile(node.parent)) ? node.parent.statements : [];
    const after = list.slice(list.indexOf(node) + 1).find((s) => flow.blockExits(s));
    return !!after && refuses(after);
  }

  // ---------- what a review item is about ----------

  // The function behind a call, for grouping review lines and for .bankrupt.json "guards":
  // { key, declare, name, at } or null.
  function identityOf(call) {
    if (!ts.isCallExpression(call)) return null;
    // checkBotId().catch(() => null): the call it settles.
    const e = skipOuter(call.expression, { await: false });
    if (ts.isPropertyAccessExpression(e) && ["catch", "then", "finally"].includes(e.name.text) && ts.isCallExpression(skipOuter(e.expression, { await: false }))) {
      return identityOf(skipOuter(e.expression, { await: false }));
    }
    const fn = values.resolveFunction(call.expression);
    const name = fn && nameOf(fn);
    if (name) {
      const id = `${cx.rel(fn.getSourceFile().fileName)}#${name}`;
      return { key: id, declare: id, name, at: fn };
    }
    const chain = values.origin(call.expression);
    if (chain?.root?.kind !== "import") return null;
    const steps = chain.steps.map((s) => (s.kind === "prop" ? `.${s.name}` : s.kind === "call" ? "()" : ` ${s.kind}`)).join("");
    const id = `${chain.root.module}#${chain.root.name}`;
    return { key: id + steps, declare: steps ? null : id, name: calleeName(call), at: null };
  }

  // ---------- callbacks a package runs later ----------

  // A callback handed to a method of an external package object (bot.onNewMention(cb)) runs
  // when that package calls it, not when it is handed over: the handing call, or null.
  // hop: { call, fn } of a path; next: the function the path enters from this hop (by reference).
  // With fn null, every enclosing callback up to the file is checked.
  // shortcut: a function reached by reference through such a method is caught on paths only, not for statement loops.
  const runsNow = (mod) => rules.review.callbacks_run_now.some((m) => mod === m || mod.startsWith(m.endsWith("/") ? m : `${m}/`));
  function isPackageMethod(c) {
    if (!ts.isCallExpression(c) || cx.paidByNode.has(c) || values.resolveFunction(c.expression)) return false;
    if (!ts.isPropertyAccessExpression(skipOuter(c.expression, { await: false }))) return false;
    const chain = values.origin(c.expression);
    const mod = chain?.root?.kind === "import" ? chain.root.module : null;
    return !!mod && !isBuiltin(mod) && !runsNow(mod);
  }
  function handedToPackage(hop, next) {
    for (let n = hop.call; n && n !== hop.fn; n = n.parent) {
      if (!isFunctionLike(n)) continue;
      let c = n;
      while (c.parent && (ts.isParenthesizedExpression(c.parent) || ts.isAsExpression(c.parent) || ts.isPropertyAssignment(c.parent) || ts.isObjectLiteralExpression(c.parent))) c = c.parent;
      const p = c.parent;
      if (p && ts.isCallExpression(p) && p.arguments.includes(c) && isPackageMethod(p)) return p;
    }
    return next && isPackageMethod(hop.call) ? hop.call : null;
  }
  const handedWhat = (c) => {
    const chain = values.origin(c.expression);
    return `${calleeName(c)}() from ${chain.root.module} is handed the code that leads to the paid call, and the package runs it later, when its own event happens, not during this request. Check what triggers that event and whether it is guarded.`;
  };

  // ---------- effectiveness ----------

  // fn: the function whose body holds both the guard and the target (or encloses them).
  function effective(d, target, fn) {
    if (d.check === "middleware") return true;
    if (!flow.dominates(d.node, target) && !conditionHolds(d, target, fn)) return false;
    if (d.check === "declared") return !flow.swallowed(d.node, target); // the user vouches for what it does
    if (d.check === "throws") {
      if (d.await && !flow.isAwaited(d.node)) return false;
      return !flow.swallowed(d.node, target);
    }
    return testedBefore(fn, target, boundSymbols(d.node), d.node, refs, false, d.type === "auth");
  }

  // if (ready && await requireUser()) { ...paid call }: the guard sits in the test, behind && only, so the
  // branch runs only after it ran. Behind ||, or with the paid call outside the branch, it may not run.
  function conditionHolds(d, target, fn) {
    if (d.check !== "result" && d.check !== "declared") return false;
    const andsOnly = (x) => {
      for (let n = d.node; n !== x.test; n = n.parent) {
        if (ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) return false;
        if (ts.isConditionalExpression(n.parent) || isFunctionLike(n.parent)) return false;
      }
      return true;
    };
    return ifsIn(fn).some((x) => flow.contains(x.test, d.node) && flow.contains(x.then, target) && andsOnly(x));
  }

  // Auth.js wrapper: `req.auth` tested before the paid call.
  function valueGuardIn(fn, target) {
    if (!authValuePatterns.length) return null;
    const isRef = (test) => {
      let hit = false;
      const go = (n) => {
        if (hit) return;
        if ((ts.isPropertyAccessExpression(n) || ts.isIdentifier(n)) && matchPrefix(values.origin(n), authValuePatterns)) hit = true;
        else ts.forEachChild(n, go);
      };
      go(test);
      return hit;
    };
    for (const x of ifsIn(fn)) {
      if (!isRef(x.test)) continue;
      if ((flow.contains(x.then, target) && holdsWith(x.test, isRef, () => false)) || (x.exits && !flow.contains(x.then, target) && flow.dominates(x.node, target) && failsWithout(x.test, isRef, () => refuses(x.then)))) {
        return { type: "auth", library: rules.auth.find((g) => g.value.length)?.library ?? "auth", check: "result", node: x.test, key: null };
      }
    }
    return null;
  }

  // Guards on the way to `target` inside `fn` (and inline callbacks of it).
  // review: code that may be a guard the rules do not know, as { node, what }.
  function guardsBefore(fn, target) {
    const out = { auth: { effective: [], unchecked: [] }, rate: { effective: [], unchecked: [] }, hints: [], review: [] };
    let pkg;
    for (const c of flow.callsIn(fn)) {
      if (c === target) continue;
      if (flow.contains(c, target)) {
        // run({ execute: async () => paidCall }): the helper decides whether the paid code runs.
        const r = runnerGuards(c, target);
        for (const d of r?.guards ?? []) (d.type === "auth" ? out.auth : out.rate).effective.push(d);
        out.review.push(...(r?.review ?? []));
        continue;
      }
      const d = guardAtCall(c);
      if (d) {
        const runs = flow.dominates(c, target) || conditionHolds(d, target, enclosingFunction(c) ?? fn);
        if (!runs) continue;
        const bucket = d.type === "auth" ? out.auth : out.rate;
        (effective(d, target, enclosingFunction(c) ?? fn) ? bucket.effective : bucket.unchecked).push(d);
      } else if (flow.dominates(c, target) && gates(c, target, enclosingFunction(c) ?? fn)) {
        if (isHint(c)) out.hints.push(c);
        out.review.push({ node: c, group: identityOf(c), name: calleeName(c), what: `${calleeName(c)}() runs before the paid call and refuses the request when its check fails. Check whether it is a sign-in check or a per-user limit.` });
      } else if (flow.dominates(c, target) && (pkg = handOff(c))) {
        out.review.push({ node: c, group: identityOf(c), name: calleeName(c), what: `${calleeName(c)}() from ${pkg} is handed the incoming request before the paid call. Packages that verify webhooks or sessions are called this way. Check whether it refuses callers it cannot verify.` });
      }
    }
    const v = valueGuardIn(fn, target);
    if (v) out.auth.effective.push(v);
    const o = operatorCheckIn(fn, target);
    if (o) out.rate.effective.push(o);
    return out;
  }

  // if (req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) return 401: only the operator
  // (a cron job, a webhook sender) holds the secret, so no user reaches the paid call (rules/guards/review.json).
  // An equality test must wrap the call; an inequality test must refuse before it.
  const EQ = [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken];
  const NE = [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken];
  const envSecret = (n) => {
    let hit = false;
    const go = (x) => {
      if (hit) return;
      if (ts.isPropertyAccessExpression(x) && rules.review.operatorSecret.test(x.name.text)) {
        const ch = values.origin(x.expression);
        if (ch && (ch.root?.name === "env" || ch.steps.some((st) => st.name === "env"))) hit = true;
      }
      if (!hit) ts.forEachChild(x, go);
    };
    go(n);
    return hit;
  };
  // "eq" when the test passes only for the secret, "ne" when it fails only for the secret, else null.
  function secretTest(test) {
    const t = skipOuter(test, { await: false });
    if (ts.isPrefixUnaryExpression(t) && t.operator === ts.SyntaxKind.ExclamationToken) return { eq: "ne", ne: "eq" }[secretTest(t.operand)] ?? null;
    if (!ts.isBinaryExpression(t)) return null;
    const k = t.operatorToken.kind;
    if (k === ts.SyntaxKind.BarBarToken) return [secretTest(t.left), secretTest(t.right)].includes("ne") ? "ne" : null;
    if (k === ts.SyntaxKind.AmpersandAmpersandToken) return [secretTest(t.left), secretTest(t.right)].includes("eq") ? "eq" : null;
    if (!(EQ.includes(k) || NE.includes(k)) || !(envSecret(t.left) || envSecret(t.right))) return null;
    // The secret compared with what the request sent; not `typeof process.env.CRON_SECRET !== "string"`.
    const other = skipOuter(envSecret(t.left) ? t.right : t.left, { await: false });
    if (envSecret(other) || constant(other) || ts.isTypeOfExpression(skipOuter(t.left, { await: false })) || ts.isTypeOfExpression(skipOuter(t.right, { await: false }))) return null;
    return EQ.includes(k) ? "eq" : "ne";
  }
  function operatorCheckIn(fn, target) {
    for (const x of ifsIn(fn)) {
      const s = secretTest(x.test);
      if ((s === "eq" && flow.contains(x.then, target)) || (s === "ne" && x.exits && !flow.contains(x.then, target) && flow.dominates(x.node, target))) {
        return { type: "operator", library: "secret check", check: "result", node: x.test, key: null };
      }
    }
    return null;
  }

  // A call that decides whether the request goes on: its result is tested and refuses the
  // caller, or its visible body throws a refusal. Awaited (a database or service call) or
  // not (a signature check). Request parsing and calls listed in rules/guards/review.json
  // are never guards.
  function gates(c, target, fn) {
    if (!ts.isCallExpression(c) || cx.paidByNode.has(c)) return false;
    if (c.arguments[0] && flow.promiseAllOf(skipOuter(c.arguments[0], { await: false }))) return false; // its elements are judged one by one
    const chain = values.origin(c.expression);
    const mod = chain?.root?.kind === "import" ? chain.root.module : null;
    if (mod && rules.review.not_guard_modules.some((m) => mod === m || mod.startsWith(m.endsWith("/") ? m : `${m}/`))) return false;
    const e = skipOuter(c.expression, { await: false });
    if (ts.isPropertyAccessExpression(e) && rules.review.request_types.includes(typeName(e.expression))) return false;
    return hintDecides(c, target, fn);
  }

  // A call into an external package (not a builtin, not listed in not_guard_modules) that is
  // given the incoming request, its headers or its body: the package name, or null.
  function handOff(c) {
    if (!ts.isCallExpression(c) || cx.paidByNode.has(c) || values.resolveFunction(c.expression)) return null;
    const chain = values.origin(c.expression);
    const mod = chain?.root?.kind === "import" ? chain.root.module : null;
    if (!mod || isBuiltin(mod) || rules.review.not_guard_modules.some((m) => mod === m || mod.startsWith(m.endsWith("/") ? m : `${m}/`))) return null;
    return c.arguments.some((a) => fromRequest(a, 0)) ? mod : null;
  }

  // req, req.headers, req.headers.get("x"), await req.text(), a variable set from one, or an
  // object literal holding one.
  function fromRequest(expr, depth) {
    let e = skipOuter(expr);
    if (!e || depth > 3) return false;
    if (ts.isObjectLiteralExpression(e)) {
      return e.properties.some((p) => (ts.isShorthandPropertyAssignment(p) ? fromRequest(p.name, depth + 1) : ts.isPropertyAssignment(p) && fromRequest(p.initializer, depth + 1)));
    }
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return fromRequest(e.left, depth + 1);
    for (;;) {
      if (isRequestTyped(e)) return true;
      if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = skipOuter(e.expression);
      else if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(skipOuter(e.expression, { await: false }))) e = skipOuter(e.expression);
      else break;
    }
    if (!ts.isIdentifier(e)) return false;
    const decl = values.resolveAlias(values.symbolOf(e)).sym?.valueDeclaration;
    return !!decl && ts.isVariableDeclaration(decl) && !!decl.initializer && fromRequest(decl.initializer, depth + 1);
  }

  // The type, or a type it extends or intersects, is one of rules/guards/review.json request_types.
  // Without packages NextRequest has no type, so the parameter's written type is read instead.
  function isRequestTyped(expr) {
    const names = rules.review.request_types;
    const seen = new Set();
    const go = (t, d) => {
      if (!t || d > 4 || seen.has(t)) return false;
      seen.add(t);
      const n = (t.getSymbol() ?? t.aliasSymbol)?.name;
      if (n && names.includes(n)) return true;
      if (t.isUnionOrIntersection()) return t.types.some((x) => go(x, d + 1));
      return t.isClassOrInterface() && (cx.checker.getBaseTypes(t) ?? []).some((x) => go(x, d + 1));
    };
    try {
      if (go(cx.checker.getTypeAtLocation(expr), 0)) return true;
    } catch {
      return false;
    }
    const decl = ts.isIdentifier(expr) ? values.resolveAlias(values.symbolOf(expr)).sym?.valueDeclaration : null;
    return !!decl && ts.isParameter(decl) && !!decl.type && ts.isTypeReferenceNode(decl.type) && names.includes(decl.type.typeName.getText());
  }

  const typeName = (expr) => {
    try {
      const t = cx.checker.getTypeAtLocation(expr);
      return (t.getSymbol() ?? t.aliasSymbol)?.name ?? null;
    } catch {
      return null;
    }
  };

  // withSession(handler): guards that run before every call of the handler, and what
  // could be a check the rules do not know. Next.js doors only. Every review line is
  // grouped under the wrapper (or action client): declaring that one function resolves all.
  function wrapperGuards(call, index) {
    const out = { guards: [], review: [] };
    const chain = values.origin(call.expression);
    const declared = declaredGuard(call, chain);
    if (declared) return { guards: [declared], review: [] };
    // Known wrappers (Auth.js auth(handler)) are read through req.auth instead.
    if (matchAny(chain, rules.proxyWrappers) || all.some((g) => matchAny(chain, g.callee) || matchAny(chain, g.middleware))) return out;
    const client = actionClient(call, chain);
    if (client) return client;
    const name = calleeName(call);
    const group = identityOf(call) ?? { key: `wrapper:${cx.rel(call.getSourceFile().fileName)}:${call.pos}`, declare: null, name, at: call };
    const w = values.resolveFunction(call.expression);
    const r = w && handlerRuns(w, index, new Map(), 0);
    if (!r) {
      const from = w ? "" : ` It comes from ${chain?.root?.kind === "import" ? chain.root.module : "code the scanner cannot see"}.`;
      out.review.push({ node: call, group, what: `${name}() wraps the handler, and the scanner cannot see how it calls it.${from} If it checks sign-in or limits each user, declare it in .bankrupt.json "guards".` });
      return out;
    }
    out.guards = r.guards;
    out.review = r.review.map((x) => ({ ...x, group }));
    return out;
  }

  // run(team, async () => paidCall) or run({ execute: async () => paidCall }): a local function handed
  // the code that holds the paid call (`target`) runs it after its own checks, like a route wrapper.
  // Its guards, and what could be a check the rules do not know, grouped under it. A function the
  // scanner cannot read is left alone here: package callbacks are handedToPackage's question.
  const runnerMemo = new Map();
  function runnerGuards(c, target) {
    if (!ts.isCallExpression(c) || cx.paidByNode.has(c)) return null;
    let index = -1;
    let prop = null;
    c.arguments.forEach((a, i) => {
      const e = skipOuter(a, { await: false });
      if (index >= 0 || !flow.contains(e, target)) return;
      if (isFunctionLike(e)) index = i;
      else if (ts.isObjectLiteralExpression(e)) {
        for (const p of e.properties) {
          const v = ts.isPropertyAssignment(p) ? skipOuter(p.initializer, { await: false }) : ts.isMethodDeclaration(p) ? p : null;
          if (v && isFunctionLike(v) && flow.contains(v, target) && propName(p.name)) [index, prop] = [i, propName(p.name)];
        }
      }
    });
    const w = index >= 0 ? values.resolveFunction(c.expression) : null;
    if (!w) return null;
    const key = `${index}:${prop}`;
    if (!runnerMemo.has(c)) runnerMemo.set(c, new Map());
    const memo = runnerMemo.get(c);
    if (memo.has(key)) return memo.get(key);
    memo.set(key, null); // in progress: a helper that reaches itself adds nothing
    const declared = declaredGuard(c, values.origin(c.expression));
    const r = declared ? { guards: [declared], review: [] } : handlerRuns(w, index, new Map(), 0, prop);
    const group = identityOf(c);
    const out = r && { guards: r.guards, review: r.review.map((x) => ({ ...x, group })) };
    memo.set(key, out);
    return out;
  }

  // Guards before every run of the handler passed to `w` at `index`: called directly, or
  // passed on to another local function (withAuth -> withMiddleware(handler, authMiddleware)),
  // with the functions passed alongside it bound to that function's parameters.
  // null when no path runs the handler.
  // prop: the handler is the `prop` member of an object argument (run({ execute })), called as
  // args.execute() or, destructured, as execute().
  function handlerRuns(w, index, bound, depth, prop = null) {
    const p = w.parameters?.[index];
    if (!p || depth > 4) return null;
    let sym = ts.isIdentifier(p.name) ? values.symbolOf(p.name) : null;
    let member = prop && sym ? sym : null; // args, for args.execute()
    if (prop && ts.isObjectBindingPattern(p.name)) {
      const el = p.name.elements.find((x) => propName(x.propertyName ?? x.name) === prop);
      sym = el && ts.isIdentifier(el.name) ? values.symbolOf(el.name) : null;
      member = null;
    }
    if (!sym) return null;
    const isSym = (a) => {
      const e = a && skipOuter(a, { await: false });
      return !!e && ts.isIdentifier(e) && values.symbolOf(e) === sym;
    };
    const invoked = (c) => {
      const e = skipOuter(c.expression, { await: false });
      if (member) return ts.isPropertyAccessExpression(e) && e.name.text === prop && isSym(e.expression);
      return isSym(e);
    };
    const calls = flow.callsIn(w).filter((c) => ts.isCallExpression(c));
    const paths = [];
    const invokes = calls.filter(invoked);
    if (invokes.length) paths.push(flow.withAssumed(bound.keys(), () => aroundInvokes(w, invokes, bound, `${nameOf(w) ?? "The wrapper"}()`)));
    for (const c of calls) {
      const j = c.arguments.findIndex(isSym);
      const g = j >= 0 ? values.resolveFunction(c.expression) : null;
      if (!g || g === w) continue;
      const next = new Map();
      g.parameters.forEach((gp, k) => {
        const a = c.arguments[k] && skipOuter(c.arguments[k], { await: false });
        if (!a || !ts.isIdentifier(gp.name)) return;
        const fn = (ts.isIdentifier(a) && bound.get(values.symbolOf(a))) || values.functionOfExpr(a);
        if (fn) next.set(values.symbolOf(gp.name), fn);
      });
      const r = handlerRuns(g, j, next, depth + 1, member ? prop : null);
      if (r) paths.push(r);
    }
    if (!paths.length) return null;
    const guards = [];
    for (const type of ["auth", "rate", "operator"]) if (paths.every((x) => x.guards.some((d) => d.type === type))) guards.push(paths[0].guards.find((d) => d.type === type));
    return { guards, review: paths.flatMap((x) => x.review) };
  }

  // Guards in `w` before every one of `invokes` (calls of the handler or of next()):
  // known guards, bound middleware (middleware(req) tested before the handler), and code
  // that could be a guard the rules do not know.
  function aroundInvokes(w, invokes, bound, label) {
    const each = invokes.map((inv) => {
      const g = guardsBefore(w, inv);
      for (const c of flow.callsIn(w)) {
        if (!ts.isCallExpression(c)) continue;
        const e = skipOuter(c.expression, { await: false });
        const mw = ts.isIdentifier(e) ? bound.get(values.symbolOf(e)) : null;
        const s = mw && middlewareSummary(mw);
        if (!s || !flow.dominates(c, inv)) continue;
        if (!testedBefore(w, inv, boundSymbols(c), c)) continue;
        for (const d of s.guards) g[d.type === "auth" ? "auth" : "rate"].effective.push({ ...d, node: c });
        g.review.push(...s.review);
      }
      return g;
    });
    const out = { guards: [], review: [] };
    for (const type of ["auth", "rate"]) {
      if (each.every((g) => g[type].effective.length)) out.guards.push(each[0][type].effective[0]);
    }
    const seen = new Set();
    const add = (node, what, name) => {
      if (seen.has(node)) return;
      seen.add(node);
      out.review.push({ node, what, name });
    };
    for (const g of each) for (const r of g.review) add(r.node, r.what, r.name);
    // A known sign-in or limit call whose result the scanner cannot see tested before the handler runs
    // (`if ("error" in r) return r.error`): it may still stop the request, so it is read, not dropped.
    // A throwing check that is swallowed or not awaited is known not to stop it, and stays dropped.
    for (const type of ["auth", "rate"]) {
      if (out.guards.some((d) => d.type === type)) continue;
      for (const g of each) for (const d of g[type].unchecked) if (d.check === "result") add(d.node, `${label} runs this ${type === "auth" ? "sign-in" : "rate limit"} call before it calls the handler, but the scanner sees no check of its result that stops the request. Check whether a failed check stops it.`, calleeName(d.node));
    }
    // Any early exit that refuses the caller before the handler runs, on every path or on one
    // branch (an API-key check beside a known session check), other than the result test of a
    // guard already seen.
    const known = [...each.flatMap((g) => [...g.auth.effective, ...g.auth.unchecked, ...g.rate.effective, ...g.rate.unchecked]), ...out.review];
    for (const c of flow.callsIn(w)) if (ts.isCallExpression(c) && guardAtCall(c)) known.push({ node: c }); // known guards on some paths only
    const runsBefore = (x, inv) => flow.dominates(x.node, inv) || (enclosingFunction(x.node) === enclosingFunction(inv) && x.node.end <= inv.pos);
    for (const x of ifsIn(w)) {
      if (!x.exits || !invokes.some((inv) => runsBefore(x, inv)) || !refuses(x.then)) continue;
      if (known.some((k) => flow.contains(x.test, k.node) || (ts.isCallExpression(k.node) && refs(x.test, boundSymbols(k.node), k.node)))) continue;
      const t = x.test.getText().replace(/\s+/g, " ");
      add(x.test, `${label} checks this before it calls the handler, and refuses the request when it fails. Check whether it is a sign-in check or a per-user limit.`, `${label} check if (${t.length > 40 ? `${t.slice(0, 39)}...` : t})`);
    }
    return out;
  }

  // A middleware function that returns the request, or a refusal for the caller to test
  // (authMiddleware): the guards before its last return, and what to review in it.
  // shortcut: only the last return is the success path; an earlier success return is not checked.
  function middlewareSummary(fn) {
    if (mwMemo.has(fn)) return mwMemo.get(fn);
    mwMemo.set(fn, null);
    const ret = returnsOf(fn).at(-1);
    const r = ret ? aroundInvokes(fn, [ret], new Map(), `${nameOf(fn) ?? "The middleware"}()`) : null;
    mwMemo.set(fn, r);
    return r;
  }

  // next-safe-action: client.use(mw1).use(mw2)...action(handler). Each middleware runs
  // before the action and must call next() for it to run.
  function actionClient(call, chain) {
    const spec = rules.actionClients.find((a) => matchPrefix(chain, a.client));
    const last = chain?.steps.at(-1);
    if (!spec || last?.kind !== "prop" || !spec.action_methods.includes(last.name)) return null;
    let e = skipOuter(call.expression, { await: false });
    while (ts.isPropertyAccessExpression(e) || ts.isCallExpression(e)) e = skipOuter(e.expression, { await: false });
    const sym = ts.isIdentifier(e) ? values.resolveAlias(values.symbolOf(e)).sym : null;
    const decl = sym?.valueDeclaration;
    const id = decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) ? `${cx.rel(decl.getSourceFile().fileName)}#${decl.name.text}` : null;
    const group = id ? { key: id, declare: id, name: decl.name.text, at: decl } : { key: `client:${cx.rel(call.getSourceFile().fileName)}:${call.pos}`, declare: null, name: spec.library, at: call };
    const hit = id && cx.config.guards.find((g) => `${g.file}#${g.name}` === id);
    if (hit) return { guards: [declaredDesc(hit, call, "declared")], review: [] };
    const out = { guards: [], review: [] };
    chain.steps.forEach((s, i) => {
      const use = chain.steps[i + 1];
      if (s.kind !== "prop" || s.name !== spec.middleware_method || use?.kind !== "call" || !use.node?.arguments[0]) return;
      const arg = use.node.arguments[0];
      const mw = values.functionOfExpr(arg) ?? values.resolveFunction(arg);
      const p = mw?.parameters?.[0];
      let nextSym = null;
      let holder = null;
      if (p && ts.isObjectBindingPattern(p.name)) {
        const el = p.name.elements.find((x) => propName(x.propertyName ?? x.name) === spec.next);
        nextSym = el && ts.isIdentifier(el.name) ? values.symbolOf(el.name) : null;
      } else if (p && ts.isIdentifier(p.name)) holder = values.symbolOf(p.name);
      const invokes = mw ? flow.callsIn(mw).filter((c) => {
        if (!ts.isCallExpression(c)) return false;
        const x = skipOuter(c.expression, { await: false });
        if (nextSym) return ts.isIdentifier(x) && values.symbolOf(x) === nextSym;
        return !!holder && ts.isPropertyAccessExpression(x) && x.name.text === spec.next && ts.isIdentifier(x.expression) && values.symbolOf(x.expression) === holder;
      }) : [];
      if (!invokes.length) {
        out.review.push({ node: arg, group, what: `The scanner cannot see where this ${spec.library} middleware calls ${spec.next}(). If it checks sign-in or limits each user, declare the client in .bankrupt.json "guards".` });
        return;
      }
      const r = aroundInvokes(mw, invokes, new Map(), `This ${spec.library} middleware`);
      for (const d of r.guards) if (!out.guards.some((x) => x.type === d.type)) out.guards.push(d);
      out.review.push(...r.review.map((x) => ({ ...x, group })));
    });
    return out;
  }

  // Unrecognised calls that look like a limit or quota (checkQuota, enforceRateLimit).
  function isHint(c) {
    if (!ts.isCallExpression(c)) return false;
    const e = skipOuter(c.expression, { await: false });
    const name = (ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : "").toLowerCase();
    if (!name || !rules.customHints.some((h) => name.includes(h))) return false;
    const root = values.origin(c.expression)?.root;
    return !root || root.kind !== "import" || !!values.resolveFunction(c.expression);
  }

  // A name alone proves nothing: the call must decide whether the paid call runs, by a
  // tested result or by a visible body that throws (awaited, not swallowed).
  function hintDecides(c, target, fn) {
    if (testedBefore(fn, target, boundSymbols(c), c, refs, true)) return true;
    const body = values.resolveFunction(c.expression);
    if (!body?.body || !canThrow(body)) return false;
    const async = !!body.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    return (!async || flow.isAwaited(c)) && !flow.swallowed(c, target);
  }

  function canThrow(fn) {
    let hit = false;
    const go = (n) => {
      // A rethrow in catch reports a failure; it does not check anything.
      if (hit || (n !== fn.body && isFunctionLike(n)) || ts.isCatchClause(n)) return;
      if (ts.isThrowStatement(n)) hit = refuses(n);
      else ts.forEachChild(n, go);
    };
    go(fn.body);
    return hit;
  }

  // Express middleware function: which guards run before every next()? Checks the rules do
  // not know that refuse the caller before next() are review lines, grouped under the middleware.
  function middlewareGuards(fn) {
    const name = nameOf(fn);
    const id = name ? `${cx.rel(fn.getSourceFile().fileName)}#${name}` : null;
    const hit = id && cx.config.guards.find((g) => `${g.file}#${g.name}` === id);
    if (hit) return { guards: [declaredDesc(hit, fn, "middleware")], review: [] };
    const nextIndex = rules.express.next_param;
    const p = fn.parameters?.[nextIndex];
    if (!p || !ts.isIdentifier(p.name)) return { guards: [], review: [] };
    const nextSym = values.symbolOf(p.name);
    const targets = flow.callsIn(fn).filter(
      (c) => ts.isCallExpression(c) && c.arguments.length === 0 && ts.isIdentifier(c.expression) && values.symbolOf(c.expression) === nextSym,
    );
    if (!targets.length) return { guards: [], review: [] };
    const out = [];
    for (const c of flow.callsIn(fn)) {
      const d = guardAtCall(c);
      if (d && targets.every((t) => effective(d, t, enclosingFunction(c) ?? fn))) out.push(d);
    }
    // With a known sign-in check before every next(), its other refusing checks (a missing token) are part of sign-in.
    if (out.some((d) => d.type === "auth")) return { guards: out, review: [] };
    const group = id ? { key: id, declare: id, name, at: fn } : { key: `middleware:${cx.rel(fn.getSourceFile().fileName)}:${fn.pos}`, declare: null, name: "an Express middleware", at: fn };
    const r = aroundInvokes(fn, targets, new Map(), `${name ?? "The middleware"}()`);
    return { guards: out, review: r.review.map((x) => ({ ...x, group })) };
  }

  // ---------- helper summaries ----------

  // A local helper is a guard if it throws when the check fails (requireUser()), or
  // returns the checked value for the caller to test.
  function summary(fn) {
    if (summaryMemo.has(fn)) return summaryMemo.get(fn);
    summaryMemo.set(fn, null);
    let s = null;
    const end = fn.body && ts.isBlock(fn.body) ? fn.body.statements.at(-1) ?? fn.body : fn.body;
    // The check runs on the way to every return: as the last statement (`await auth.protect();`, `return
    // auth.protect()`), before it, and not after an earlier `return` that skips it.
    const PLAIN = [ts.SyntaxKind.AwaitExpression, ts.SyntaxKind.ParenthesizedExpression, ts.SyntaxKind.ExpressionStatement, ts.SyntaxKind.ReturnStatement,
      ts.SyntaxKind.AsExpression, ts.SyntaxKind.NonNullExpression, ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.VariableDeclarationList, ts.SyntaxKind.VariableStatement];
    const isEnd = (n) => {
      for (let x = n; x !== end; x = x.parent) if (!x.parent || !PLAIN.includes(x.parent.kind)) return x.parent === end;
      return true;
    };
    const always = (n) => (isEnd(n) || flow.dominates(n, end)) && values.returnsOf(fn).every((r) => flow.contains(r, n) || flow.dominates(n, r));
    for (const c of fn.body ? flow.callsIn(fn) : []) {
      const d = guardAtCall(c);
      if (!d || enclosingFunction(c) !== fn) continue;
      const async = !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      if ((d.check === "throws" || d.check === "declared") && (!d.await || flow.isAwaited(c)) && always(c) && !flow.swallowed(c, end)) {
        s = { type: d.type, library: d.library, check: "throws", await: async, key: d.key };
        break;
      }
      if (d.check === "result") {
        const bound = boundSymbols(c);
        const throwsOnFail = ifsIn(fn).some((x) => refs(x.test, bound, c) && x.exits && throwsIn(x.then) && always(x.node));
        if (throwsOnFail) {
          s = { type: d.type, library: d.library, check: "throws", await: async, key: d.key };
          break;
        }
        const returnsIt = values.returnsOf(fn).some((r) => refs(r.expression, bound, c));
        const conciseIt = fn.body && !ts.isBlock(fn.body) && flow.contains(fn.body, c);
        if (returnsIt || conciseIt) {
          s = { type: d.type, library: d.library, check: "result", await: async, key: d.key };
          break;
        }
      }
    }
    // authMiddleware(): returns a refusal (401) unless a known guard passes; the caller tests the result.
    if (!s && fn.body && returnsOf(fn).some((r) => refuses(r))) {
      const m = middlewareSummary(fn);
      const d = m?.guards.find((x) => x.type === "auth") ?? m?.guards[0];
      if (d) s = { type: d.type, library: d.library, check: "result", await: !!fn.modifiers?.some((x) => x.kind === ts.SyntaxKind.AsyncKeyword), key: d.key };
    }
    summaryMemo.set(fn, s);
    return s;
  }

  const throwsIn = (stmt) => {
    const list = ts.isBlock(stmt) ? stmt.statements : [stmt];
    return list.some((s) => ts.isThrowStatement(s) || (ts.isExpressionStatement(s) && flow.blockExits(s)));
  };

  // ---------- rate-limit size, for the worst-case cost (M4) ----------

  // Requests a limiter allows per window, read from constants as rules/guards/rate-limit.json
  // "limit" says: { count, seconds, location } or { why, location } when it cannot be read.
  // `name` says which limit, for the worst-case line: a declared function, or the library and line.
  function limitOf(d) {
    const location = cx.loc(d.node);
    const declared = d.library.replace(/ \(declared.*$/, "");
    const name = declared !== d.library ? declared : `${d.library} at ${location.file}:${location.line}`;
    const size = limitSize(d, location);
    return size.why ? { ...size, name } : size;
  }
  function limitSize(d, location) {
    const spec = d.limit;
    if (!spec) return { why: `the scanner does not read how many requests ${d.library.replace(/ \(declared.*$/, "")} allows`, location };
    let obj = null;
    if (spec.options) obj = values.resolveObject(d.node.arguments?.[0]);
    else {
      const make = values.origin(d.node.expression)?.steps.find((s) => (s.kind === "new" || s.kind === "call") && s.node)?.node;
      obj = make && values.resolveObject(make.arguments?.[0]);
    }
    if (!obj) return { why: `the options of the ${d.library} limiter could not be read`, location };
    const num = (names, scale = 1) => {
      for (const n of names) {
        const p = obj.props.get(n);
        if (p) return { value: typeof values.constValue(p.value) === "number" ? values.constValue(p.value) * scale : null, node: p.node };
      }
      return null;
    };
    let count, seconds, at;
    if (spec.constructor_option) {
      const p = obj.props.get(spec.constructor_option);
      const call = p && values.definingExpr(p.value);
      if (!call || !ts.isCallExpression(call)) return { why: `${spec.constructor_option} of the ${d.library} limiter could not be read`, location };
      count = { value: values.constValue(call.arguments[spec.count_arg]) };
      const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(String(values.constValue(call.arguments[spec.window_arg]) ?? ""));
      seconds = { value: m ? Number(m[1]) * { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : null };
      at = cx.loc(call);
    } else {
      count = num(spec.count);
      seconds = spec.window_ms ? num(spec.window_ms, 0.001) : num(spec.window_seconds);
      at = count?.node ? cx.loc(count.node) : location;
    }
    if (typeof count?.value !== "number" || !(count.value > 0) || !(seconds?.value > 0)) {
      return { why: `the ${d.library} limit at ${at.file}:${at.line} is not a fixed number of requests per fixed window (library defaults are not assumed)`, location: at };
    }
    return { count: count.value, seconds: seconds.value, location: at };
  }

  // ---------- rate-limit keys ----------

  function keyOf(g, call, chain) {
    const k = g.key ?? {};
    if (k.arg !== undefined) {
      const e = call.arguments[k.arg];
      return e ? { ...classify(e), location: cx.loc(e) } : { class: "unknown", location: null };
    }
    if (k.option) {
      const cfg = values.resolveObject(call.arguments?.[0]);
      const opt = cfg?.props.get(k.option);
      if (!opt) return { class: cfg?.unknown ? "unknown" : k.default ?? "unknown", location: null };
      const fn = values.functionOfExpr(opt.value);
      const exprs = fn ? (fn.body && !ts.isBlock(fn.body) ? [fn.body] : values.returnsOf(fn).map((r) => r.expression)) : [];
      return { class: combine(exprs.map((e) => classify(e).class)), location: cx.loc(opt.node) };
    }
    if (k.constructor_option) {
      const make = chain.steps.find((s) => s.kind === "call" && s.node)?.node;
      const opt = make && values.resolveObject(make.arguments[0])?.props.get(k.constructor_option);
      if (!opt) return { class: k.default ?? "unknown", location: null };
      const names = ts.isArrayLiteralExpression(skipOuter(opt.value)) ? skipOuter(opt.value).elements.map((x) => values.constValue(x)) : [];
      return { class: combine(names.map(nameClass)), location: cx.loc(opt.node) };
    }
    return { class: "unknown", location: null };
  }

  const nameClass = (s) => {
    const l = String(s ?? "").toLowerCase();
    if (rules.keys.client.has(l)) return "client";
    if (rules.keys.ip.has(l)) return "ip";
    if (rules.keys.user.has(l)) return "user";
    return "unknown";
  };

  function combine(classes) {
    let best = "unknown";
    for (const c of classes) if (typeof c === "string" && RANK[c] > RANK[best]) best = c;
    const param = classes.find((c) => typeof c === "object");
    return best === "unknown" && param ? param : best;
  }

  // Is the value derived from a sign-in result (session.user.id, userId from auth())?
  function fromAuth(expr, depth = 0) {
    let e = skipOuter(expr);
    if (depth > 8) return false;
    if (matchPrefix(values.origin(e), authValuePatterns)) return true;
    while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) {
      e = skipOuter(e.expression);
    }
    if (ts.isCallExpression(e)) return guardAtCall(e)?.type === "auth";
    if (!ts.isIdentifier(e)) return false;
    const decl = values.resolveAlias(values.symbolOf(e)).sym?.valueDeclaration;
    if (!decl) return false;
    let holder = decl;
    while (ts.isBindingElement(holder)) holder = holder.parent.parent;
    if (ts.isVariableDeclaration(holder) && holder.initializer) return fromAuth(holder.initializer, depth + 1);
    return false;
  }

  // user | ip | client (from the request body or query) | unknown | { param: i }
  function classify(expr, depth = 0) {
    const e = skipOuter(expr);
    if (!e || depth > 8) return { class: "unknown" };
    // A key joined from parts: one part the caller chooses gives each caller as many buckets as it likes.
    const joined = (parts) => ({ class: parts.includes("client") ? "client" : combine(parts) });
    if (ts.isTemplateExpression(e)) return joined(e.templateSpans.map((s) => classify(s.expression, depth + 1).class));
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return joined([classify(e.left, depth + 1).class, classify(e.right, depth + 1).class]);
    if (ts.isBinaryExpression(e)) return { class: combine([classify(e.left, depth + 1).class, classify(e.right, depth + 1).class]) };
    if (ts.isConditionalExpression(e)) return { class: combine([classify(e.whenTrue, depth + 1).class, classify(e.whenFalse, depth + 1).class]) };
    if (ts.isStringLiteralLike(e)) return { class: nameClass(e.text) === "ip" ? "ip" : "unknown" };
    if (fromAuth(e)) return { class: "user" };
    if (ts.isCallExpression(e) && matchAny(values.origin(e.expression), rules.keys.ipCalls)) return { class: "ip" };

    const names = [];
    let cur = e;
    for (;;) {
      if (ts.isPropertyAccessExpression(cur)) names.unshift(cur.name.text);
      else if (ts.isElementAccessExpression(cur) && ts.isStringLiteralLike(cur.argumentExpression)) names.unshift(cur.argumentExpression.text);
      else if (ts.isCallExpression(cur)) for (const a of cur.arguments) if (ts.isStringLiteralLike(a)) names.unshift(a.text);
      const next = ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isCallExpression(cur) ? cur.expression : null;
      if (!next) break;
      cur = skipOuter(next);
    }
    const classes = names.map(nameClass);
    if (classes.includes("client")) return { class: "client" };
    if (classes.includes("ip")) return { class: "ip" };
    // forwarded.split(",")[0], body.userId: the variable at the root of the chain, read where it is set.
    // A root the request body supplies wins over a name: body.userId is whatever the caller sends.
    const root = cur !== e && ts.isIdentifier(cur) ? classify(cur, depth + 1).class : null;
    if (root === "client") return { class: "client" };
    if (classes.includes("user")) return { class: "user" };
    if (typeof root === "string" && root !== "unknown") return { class: root };

    if (ts.isIdentifier(e)) {
      const decl = values.resolveAlias(values.symbolOf(e)).sym?.valueDeclaration;
      if (decl && ts.isParameter(decl) && isFunctionLike(decl.parent)) return { class: { param: decl.parent.parameters.indexOf(decl) } };
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return classify(decl.initializer, depth + 1);
      if (decl && ts.isBindingElement(decl)) {
        // const { userId } = await req.json(): taken from what the caller sent.
        let holder = decl;
        while (ts.isBindingElement(holder)) holder = holder.parent.parent;
        if (ts.isVariableDeclaration(holder) && holder.initializer && classify(holder.initializer, depth + 1).class === "client") return { class: "client" };
        const key = decl.propertyName ? propName(decl.propertyName) : decl.name.text;
        const c = nameClass(key);
        if (c !== "unknown") return { class: c };
      }
    }
    return { class: "unknown" };
  }

  function mapParamKey(key, call) {
    if (typeof key.class !== "object") return key;
    const arg = call.arguments[key.class.param];
    return arg ? { ...classify(arg), location: cx.loc(arg) } : { class: "unknown", location: key.location };
  }

  return { guardAtCall, guardAtMiddleware, guardsBefore, middlewareGuards, wrapperGuards, effective, testedBefore, identityOf, limitOf, handedToPackage, handedWhat, fromRequest };
}
