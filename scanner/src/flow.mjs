// Call graph and control flow inside functions: which calls a function makes, which
// paid calls it reaches and through which call sites (S7), and whether one node always
// runs before another.
import { enclosingFunction, isFunctionLike, skipOuter, ts } from "./parser.mjs";
import { matchAny } from "./values.mjs";

const MAX_PATHS_PER_CALL = 8;

export function createFlow(cx, values) {
  const callsMemo = new Map();
  const targetsMemo = new Map();
  const reachMemo = new Map();
  const reaching = new Set();
  const clientFiles = new Map();
  let assumed = new Set(); // wrapper parameters known to be set at the call being followed

  // Every call, `new` and JSX element in a function, including inline callbacks, excluding
  // nested named functions (those run only when called, and calls to them are followed).
  // A JSX element renders a Server Component: <Draft /> runs Draft on the server.
  function callsIn(fn) {
    if (callsMemo.has(fn)) return callsMemo.get(fn);
    const out = [];
    const go = (n) => {
      if (n !== fn && (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isMethodDeclaration(n))) return;
      if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) out.push(n);
      ts.forEachChild(n, go);
    };
    if (fn.body) go(fn.body);
    callsMemo.set(fn, out);
    return out;
  }

  // Local functions a call can run: the callee, and functions passed by reference.
  function callTargets(call) {
    if (targetsMemo.has(call)) return targetsMemo.get(call);
    const out = [];
    if (ts.isCallExpression(call)) {
      const f = values.resolveFunction(call.expression);
      if (f) out.push(f);
      for (const m of values.implementations(call.expression)) if (!out.includes(m)) out.push(m);
    }
    if (ts.isJsxSelfClosingElement(call) || ts.isJsxOpeningElement(call)) {
      const f = values.resolveFunction(call.tagName);
      if (f && !isClientFile(f.getSourceFile())) out.push(f);
      targetsMemo.set(call, out);
      return out;
    }
    for (const a of call.arguments ?? []) {
      const e = skipOuter(a, { await: false });
      if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
        const f = values.resolveFunction(e);
        if (f && !out.includes(f)) out.push(f);
      }
    }
    targetsMemo.set(call, out);
    return out;
  }

  // "use client" components run in the browser; their paid calls go through the app's own API.
  function isClientFile(sf) {
    if (!clientFiles.has(sf)) {
      let client = false;
      for (const s of sf.statements) {
        if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression)) break;
        if (s.expression.text === cx.rules.next.client_directive) client = true;
      }
      clientFiles.set(sf, client);
    }
    return clientFiles.get(sf);
  }

  // Run fn while treating `if (param)` on these parameter symbols as taken.
  function withAssumed(syms, fn) {
    const prev = assumed;
    assumed = new Set([...prev, ...syms]);
    try {
      return fn();
    } finally {
      assumed = prev;
    }
  }
  const assumedTrue = (expr) => {
    const e = skipOuter(expr, { await: false });
    return assumed.size > 0 && ts.isIdentifier(e) && assumed.has(values.symbolOf(e));
  };

  // Paid calls reachable from a function:
  // [{ paid, hops: [{ call, fn }, ...] }], each hop a call site and the function it is in.
  function reach(fn) {
    if (reachMemo.has(fn)) return reachMemo.get(fn);
    if (reaching.has(fn)) return [];
    reaching.add(fn);
    const found = [];
    try {
      for (const call of callsIn(fn)) {
        const paid = cx.paidByNode.get(call);
        if (paid) found.push({ paid, hops: [{ call, fn }] });
        for (const t of callTargets(call)) for (const r of reach(t)) found.push({ paid: r.paid, hops: [{ call, fn }, ...r.hops] });
      }
    } finally {
      reaching.delete(fn); // an error must not leave fn marked as in progress
    }
    const kept = [];
    const perCall = new Map();
    for (const r of found) {
      const n = perCall.get(r.paid) ?? 0;
      if (n >= MAX_PATHS_PER_CALL) {
        cx.pathLimitHit.add(r.paid);
        continue;
      }
      perCall.set(r.paid, n + 1);
      kept.push(r);
    }
    reachMemo.set(fn, kept);
    return kept;
  }

  const leadsToPaid = (call) => cx.paidByNode.has(call) || callTargets(call).some((t) => reach(t).length > 0);

  // ---------- dominance ----------

  const contains = (outer, inner) => !!outer && inner.pos >= outer.pos && inner.end <= outer.end && outer.getSourceFile() === inner.getSourceFile();

  // Is child `c` of `p` evaluated every time `p` runs, before `p` finishes?
  function alwaysRuns(p, c) {
    if (ts.isIfStatement(p)) return c === p.expression || (c === p.thenStatement && assumedTrue(p.expression));
    if (ts.isConditionalExpression(p)) return c === p.condition;
    if (ts.isBinaryExpression(p)) {
      const k = p.operatorToken.kind;
      const shortCircuit = [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
        ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken];
      return !shortCircuit.includes(k) || c === p.left;
    }
    if (ts.isForStatement(p)) return c === p.initializer || c === p.condition;
    if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return c === p.expression;
    if (ts.isWhileStatement(p)) return c === p.expression;
    if (ts.isDoStatement(p)) return true;
    if (ts.isTryStatement(p)) return c === p.tryBlock || c === p.finallyBlock;
    if (ts.isCatchClause(p) || ts.isCaseClause(p) || ts.isDefaultClause(p) || ts.isCaseBlock(p)) return false;
    if (ts.isSwitchStatement(p)) return c === p.expression;
    if (isFunctionLike(p) || ts.isClassLike(p)) return false;
    return true;
  }

  // Mutually exclusive siblings: never both on one run.
  function exclusive(p, a, b) {
    if (ts.isIfStatement(p)) return a !== p.expression && b !== p.expression;
    if (ts.isConditionalExpression(p)) return a !== p.condition && b !== p.condition;
    if (ts.isTryStatement(p)) return a === p.tryBlock && b === p.catchClause;
    return false;
  }

  // Does `a` run on every path that reaches `t` (in the same function, or in a function
  // that encloses an inline callback containing `t`), before `t`?
  function dominates(a, t) {
    const fa = enclosingFunction(a);
    let tt = t;
    for (let ft = enclosingFunction(tt); ft !== fa; ft = enclosingFunction(tt)) {
      if (!ft) return false;
      tt = ft;
    }
    // `a` encloses t, or sits inside t's own arguments: it cannot stop t from running.
    if (a !== tt && (contains(a, tt) || contains(tt, a))) return false;
    const tAnc = new Set();
    for (let n = tt; n; n = n.parent) tAnc.add(n);
    let c = a;
    for (;;) {
      const p = c.parent;
      if (!p) return false;
      if (tAnc.has(p)) {
        let tc = tt;
        while (tc.parent !== p) tc = tc.parent;
        if (tc === c) return true; // a contains t's branch point, e.g. if-condition containing the call
        if (exclusive(p, c, tc)) return false;
        return c.end <= tc.getStart();
      }
      if (!alwaysRuns(p, c)) return false;
      c = p;
    }
  }

  // A throwing check inside try { } whose catch carries on is swallowed.
  function swallowed(guard, t) {
    for (let n = guard.parent; n && !isFunctionLike(n); n = n.parent) {
      if (ts.isTryStatement(n) && contains(n.tryBlock, guard) && !contains(n.tryBlock, t)) {
        if (n.catchClause && !blockExits(n.catchClause.block)) return true;
      }
    }
    return false;
  }

  function isExitCall(expr) {
    const e = skipOuter(expr);
    return ts.isCallExpression(e) && !!matchAny(values.origin(e.expression), cx.rules.next.exitPatterns);
  }

  function blockExits(stmt) {
    const list = ts.isBlock(stmt) ? stmt.statements : [stmt];
    return list.some(
      (s) => ts.isReturnStatement(s) || ts.isThrowStatement(s) || (ts.isExpressionStatement(s) && isExitCall(s.expression)) ||
        (ts.isBlock(s) && blockExits(s)),
    );
  }

  // [a, b] passed to Promise.all -> that call (a rejected element rejects the whole).
  function promiseAllOf(arr) {
    const call = arr?.parent;
    if (!call || !ts.isCallExpression(call) || call.arguments[0] !== arr) return null;
    const ch = values.origin(call.expression);
    return ch?.root?.kind === "global" && ch.root.name === "Promise" && ch.steps.length === 1 && ch.steps[0].name === "all" ? call : null;
  }

  const isAwaited = (node) => {
    let p = node.parent;
    while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p))) p = p.parent;
    if (p && ts.isArrayLiteralExpression(p) && promiseAllOf(p)) return isAwaited(promiseAllOf(p));
    return !!p && (ts.isAwaitExpression(p) || ts.isReturnStatement(p) || ts.isArrowFunction(p));
  };

  return { callsIn, callTargets, reach, leadsToPaid, dominates, swallowed, blockExits, isAwaited, contains, promiseAllOf, withAssumed, isClientFile };
}
