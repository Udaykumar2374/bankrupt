// Loops around paid calls (BK003). A loop is bounded when a condition that must hold
// to keep going (or an exit inside it) compares a counter that only moves one way, or
// a clock, with a value the loop never changes. SDK tool loops are bounded by their
// stop condition or by the SDK default from rules/services.
import { enclosingFunction, isFunctionLike, isLoop, skipOuter, ts, walk } from "./parser.mjs";
import { matchAny } from "./values.mjs";

const K = ts.SyntaxKind;
const MUTATORS = new Set(["push", "unshift", "splice", "concat"]);
const GROW = new Set(["add", "push", "unshift"]);
const SHRINK = new Set(["delete", "clear", "pop", "shift", "splice"]);

export function createLoops(cx, values, flow) {
  const { rules } = cx;

  // Writes to each variable inside `scope`: "inc", "dec" or "other".
  function writesIn(scope) {
    const out = new Map();
    const add = (id, how) => {
      const s = ts.isIdentifier(id) ? values.symbolOf(id) : null;
      if (!s) return;
      if (!out.has(s)) out.set(s, new Set());
      out.get(s).add(how);
    };
    walk(scope, (n) => {
      if (n !== scope && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n))) return false;
      if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [K.PlusPlusToken, K.MinusMinusToken].includes(n.operator)) {
        add(skipOuter(n.operand), n.operator === K.PlusPlusToken ? "inc" : "dec");
      } else if (ts.isBinaryExpression(n) && ts.isIdentifier(skipOuter(n.left))) {
        const op = n.operatorToken.kind;
        const v = values.constValue(n.right);
        if (op === K.PlusEqualsToken) add(skipOuter(n.left), typeof v === "number" && v > 0 ? "inc" : typeof v === "number" && v < 0 ? "dec" : "other");
        else if (op === K.MinusEqualsToken) add(skipOuter(n.left), typeof v === "number" && v > 0 ? "dec" : "other");
        else if (op === K.EqualsToken) add(skipOuter(n.left), selfStep(n.left, n.right));
        else if (op >= K.FirstCompoundAssignment && op <= K.LastCompoundAssignment) add(skipOuter(n.left), "other");
      } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && MUTATORS.has(n.expression.name.text)) {
        const obj = skipOuter(n.expression.expression);
        if (ts.isIdentifier(obj)) add(obj, "other");
      }
    });
    return out;
  }

  // x = x + 1 -> inc
  function selfStep(left, right) {
    const r = skipOuter(right);
    if (!ts.isBinaryExpression(r) || ![K.PlusToken, K.MinusToken].includes(r.operatorToken.kind)) return "other";
    const ls = values.symbolOf(skipOuter(left));
    const same = ts.isIdentifier(skipOuter(r.left)) && values.symbolOf(skipOuter(r.left)) === ls;
    const step = values.constValue(r.right);
    if (!same || typeof step !== "number" || step === 0) return "other";
    return (r.operatorToken.kind === K.PlusToken) === step > 0 ? "inc" : "dec";
  }

  // Does `e` stay the same on every turn of the loop?
  function invariant(e, writes) {
    let ok = true;
    const go = (n) => {
      if (!ok) return;
      if (ts.isCallExpression(n) || ts.isAwaitExpression(n)) ok = false;
      else if (ts.isIdentifier(n)) {
        const s = values.symbolOf(n);
        if (s && writes.has(s)) ok = false;
      }
      ts.forEachChild(n, go);
    };
    go(skipOuter(e));
    return ok;
  }

  const isTime = (e) => {
    const x = skipOuter(e);
    return ts.isCallExpression(x) && !!matchAny(values.origin(x.expression), rules.timeSources);
  };

  // A comparison that bounds the loop. `stopWhenTrue`: the loop leaves when it is true
  // (an exit test); otherwise it continues while it is true (a loop condition).
  function boundingComparison(cmp, writes, stopWhenTrue) {
    const c = skipOuter(cmp, { await: false });
    if (!ts.isBinaryExpression(c)) return false;
    const op = c.operatorToken.kind;
    if (![K.LessThanToken, K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken].includes(op)) return false;
    const sides = [[c.left, c.right, false], [c.right, c.left, true]];
    for (const [counter, other, flipped] of sides) {
      if (!invariant(other, writes)) continue;
      // continue-while "counter < bound" needs the counter to grow; exit-when "counter > bound" too.
      let less = op === K.LessThanToken || op === K.LessThanEqualsToken;
      if (flipped) less = !less;
      const wantGrow = stopWhenTrue ? !less : less;
      if (isTime(counter)) return wantGrow;
      const coll = sizeOf(counter);
      if (coll) {
        if (wantGrow && onlyGrows(coll, cmp)) return true;
        continue;
      }
      const id = counterId(counter);
      const s = id && values.symbolOf(id);
      const how = s && writes.get(s);
      if (!how || how.has("other") || how.size !== 1) continue;
      if (how.has(wantGrow ? "inc" : "dec")) return true;
    }
    return false;
  }

  // seen.size / list.length -> the collection's identifier.
  function sizeOf(e) {
    const x = skipOuter(e, { await: false });
    if (!ts.isPropertyAccessExpression(x) || !["size", "length"].includes(x.name.text)) return null;
    const obj = skipOuter(x.expression, { await: false });
    return ts.isIdentifier(obj) ? obj : null;
  }

  // Inside the loop holding `cmp` the collection only gets items (add, push, unshift, also
  // in inline callbacks such as forEach) and is never emptied, shrunk or replaced.
  // shortcut: a turn that adds nothing still loops; same as a counter bumped inside an if.
  function onlyGrows(id, cmp) {
    let loop = cmp;
    while (loop && !isLoop(loop)) loop = loop.parent;
    const sym = values.symbolOf(id);
    if (!loop || !sym) return false;
    let grows = false;
    let other = false;
    walk(loop, (n) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && values.symbolOf(skipOuter(n.expression.expression)) === sym) {
        const m = n.expression.name.text;
        if (GROW.has(m)) grows = true;
        else if (SHRINK.has(m)) other = true;
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) {
        const l = skipOuter(n.left);
        const target = ts.isPropertyAccessExpression(l) && l.name.text === "length" ? skipOuter(l.expression) : l;
        if (ts.isIdentifier(target) && values.symbolOf(target) === sym) other = true;
      }
    });
    return grows && !other;
  }

  // `turns` in `turns`, `++turns`, `turns++`.
  function counterId(e) {
    const x = skipOuter(e, { await: false });
    if (ts.isIdentifier(x)) return x;
    if ((ts.isPrefixUnaryExpression(x) || ts.isPostfixUnaryExpression(x)) && ts.isIdentifier(skipOuter(x.operand))) return skipOuter(x.operand);
    return null;
  }

  // a && b && c -> [a, b, c]; a || b bounds only if both sides do.
  function boundedCondition(cond, writes, stopWhenTrue) {
    const c = skipOuter(cond, { await: false });
    if (ts.isBinaryExpression(c) && c.operatorToken.kind === (stopWhenTrue ? K.BarBarToken : K.AmpersandAmpersandToken)) {
      return boundedCondition(c.left, writes, stopWhenTrue) || boundedCondition(c.right, writes, stopWhenTrue);
    }
    if (ts.isBinaryExpression(c) && c.operatorToken.kind === (stopWhenTrue ? K.AmpersandAmpersandToken : K.BarBarToken)) {
      return boundedCondition(c.left, writes, stopWhenTrue) && boundedCondition(c.right, writes, stopWhenTrue);
    }
    return boundingComparison(c, writes, stopWhenTrue) ? c : false;
  }

  // if (++turns > MAX) break/throw/return inside the loop body.
  function exitBound(loop, writes) {
    let found = null;
    walk(loop.statement, (n) => {
      if (found || isFunctionLike(n)) return false;
      if (ts.isIfStatement(n) && leavesLoop(n.thenStatement, loop)) {
        const c = boundedCondition(n.expression, writes, true);
        if (c) found = c;
      }
    });
    return found;
  }

  function leavesLoop(stmt, loop) {
    let leaves = false;
    const go = (n, inner) => {
      if (leaves || isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) leaves = true;
      else if (ts.isBreakStatement(n) && !inner && !n.label) leaves = true;
      else if (ts.isBreakStatement(n) && n.label && ts.isLabeledStatement(loop.parent) && loop.parent.label.text === n.label.text) leaves = true;
      ts.forEachChild(n, (c) => go(c, inner || isLoop(c) || ts.isSwitchStatement(c)));
    };
    go(stmt, false);
    return leaves;
  }

  // -> { bounded, bound }
  function analyzeLoop(loop) {
    if (ts.isForOfStatement(loop) || ts.isForInStatement(loop)) return { bounded: true, bound: `for...${ts.isForOfStatement(loop) ? "of" : "in"} over ${skipOuter(loop.expression).getText()}` };
    const writes = writesIn(loop);
    const cond = ts.isForStatement(loop) ? loop.condition : loop.expression;
    if (cond) {
      const c = boundedCondition(cond, writes, false);
      if (c) return { bounded: true, bound: c.getText(), attempts: attemptsOf(c, false) };
    }
    const exit = exitBound(loop, writes);
    if (exit) return { bounded: true, bound: `exit when ${exit.getText()}`, attempts: attemptsOf(exit, true) };
    return { bounded: false, bound: null, attempts: null };
  }

  // Calls inside the loop that pay, directly or through a helper.
  function paidCallsIn(loop) {
    const out = [];
    walk(loop, (n) => {
      if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) return false;
      if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && flow.leadsToPaid(n)) out.push(n);
    });
    return out;
  }

  function statementLoops(sourceFiles) {
    const out = [];
    for (const sf of sourceFiles) {
      walk(sf, (n) => {
        if (!isLoop(n)) return;
        const calls = paidCallsIn(n);
        if (!calls.length) return;
        const a = analyzeLoop(n);
        const retry = ts.isForOfStatement(n) || ts.isForInStatement(n) ? null : loopRetry(n, calls);
        out.push({ kind: "loop", node: n, fn: enclosingFunction(n), calls, bounded: a.bounded, bound: a.bound, retry, attempts: retry && a.bounded ? a.attempts : null });
      });
    }
    return out;
  }

  // Self-recursion around a paid call; bounded by a depth parameter checked against a limit.
  function recursionLoops(sourceFiles) {
    const out = [];
    for (const sf of sourceFiles) {
      walk(sf, (fn) => {
        if (!isFunctionLike(fn) || !fn.body) return;
        const calls = flow.callsIn(fn);
        const self = calls.filter((c) => ts.isCallExpression(c) && values.resolveFunction(c.expression) === fn);
        if (!self.length) return;
        const paying = calls.filter((c) => !self.includes(c) && flow.leadsToPaid(c));
        if (!paying.length) return;
        const bound = depthBound(fn, self);
        const retry = selfRetry(fn, self, paying);
        out.push({ kind: "recursion", node: locationNode(fn), at: retry?.at ?? null, fn, calls: paying, bounded: !!bound, bound: bound?.text ?? null,
          retry: retry?.kind ?? null, attempts: retry && bound ? attemptsOf(bound.cmp, true) : null });
      });
    }
    return out;
  }

  const locationNode = (fn) => (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) ? fn.parent.parent.parent : fn;

  function depthBound(fn, selfCalls) {
    for (const [i, p] of fn.parameters.entries()) {
      if (!ts.isIdentifier(p.name)) continue;
      const ps = values.symbolOf(p.name);
      const grows = selfCalls.every((c) => {
        const a = skipOuter(c.arguments[i] ?? ts.factory.createIdentifier("undefined"));
        if (!ts.isBinaryExpression(a) || !ts.isIdentifier(skipOuter(a.left)) || values.symbolOf(skipOuter(a.left)) !== ps) return false;
        const step = values.constValue(a.right);
        return typeof step === "number" && step !== 0 && [K.PlusToken, K.MinusToken].includes(a.operatorToken.kind);
      });
      if (!grows) continue;
      const writes = new Map([[ps, new Set([selfCalls[0].arguments[i].operatorToken.kind === K.PlusToken ? "inc" : "dec"])]]);
      let found = null;
      walk(fn.body, (n) => {
        if (found || (n !== fn.body && isFunctionLike(n))) return false;
        if (ts.isIfStatement(n) && flow.blockExits(n.thenStatement)) {
          const c = boundedCondition(n.expression, writes, true);
          if (c) found = { text: `exit when ${c.getText()}`, cmp: c };
        }
      });
      if (found) return found;
    }
    return null;
  }

  // ---------- retries (BK004) ----------
  // A retry repeats the same request: nothing the paid calls read changes from one attempt to
  // the next. A loop that sends something new each turn (an agent loop that pushes the answer
  // back, a rewrite loop) is not a retry. "billed": it calls again after an answer it rejected,
  // which was billed. "error": only a failed call brings it back.

  // The symbols a call's arguments read.
  function readsOf(call) {
    const out = new Set();
    for (const a of call.arguments ?? []) walk(a, (n) => {
      if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) return;
      if (ts.isPropertyAssignment(n.parent) && n.parent.name === n) return;
      if (ts.isIdentifier(n)) { const s = values.symbolOf(n); if (s) out.add(s); }
    });
    return out;
  }
  const within = (node, scope) => node.getSourceFile() === scope.getSourceFile() && node.pos >= scope.pos && node.end <= scope.end;
  function sameRequest(calls, scope, writes) {
    return calls.every((c) => [...readsOf(c)].every((s) => !writes.has(s) && !(s.valueDeclaration && within(s.valueDeclaration, scope) && !within(s.valueDeclaration, c))));
  }
  // The variables a paid call's answer is stored in: const { text } = await call(...), r = await call(...).
  function answersOf(calls) {
    const out = new Set();
    const names = (b) => (ts.isIdentifier(b) ? [b] : (b.elements ?? []).flatMap((e) => (ts.isOmittedExpression(e) ? [] : names(e.name))));
    for (const c of calls) {
      let p = c.parent;
      while (p && (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p))) p = p.parent;
      const ids = p && ts.isVariableDeclaration(p) ? names(p.name) : p && ts.isBinaryExpression(p) && p.operatorToken.kind === K.EqualsToken ? [skipOuter(p.left)].filter(ts.isIdentifier) : [];
      for (const id of ids) { const s = values.symbolOf(id); if (s) out.add(s); }
    }
    return out;
  }
  const mentions = (node, syms) => {
    let hit = false;
    walk(node, (n) => { if (!hit && ts.isIdentifier(n) && syms.has(values.symbolOf(n))) hit = true; });
    return hit;
  };
  const inCatch = (node, stop) => { for (let n = node.parent; n && n !== stop; n = n.parent) if (ts.isCatchClause(n)) return n; return null; };
  // A call other than the paid ones that reads the answer (JSON.parse(text)) can throw on a billed answer.
  const checksAnswer = (block, calls, answers) => {
    let hit = false;
    walk(block, (n) => {
      if (hit || isFunctionLike(n)) return false;
      if (ts.isCallExpression(n) && !calls.some((c) => within(c, n) || within(n, c)) && n.arguments.some((a) => mentions(a, answers))) hit = true;
    });
    return hit;
  };
  const alwaysLeaves = (block) => !!block && block.statements.some((s) => ts.isThrowStatement(s) || ts.isReturnStatement(s));

  // ok = r.output_text === "ok": variables computed from an answer inside `scope` count as the answer.
  function derived(answers, scope) {
    for (let pass = 0; pass < 3; pass++) {
      const before = answers.size;
      walk(scope, (n) => {
        if (isFunctionLike(n)) return false;
        const [left, right] = ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer ? [n.name, n.initializer]
          : ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken && ts.isIdentifier(skipOuter(n.left)) ? [skipOuter(n.left), n.right] : [];
        if (left && mentions(right, answers)) { const s = values.symbolOf(left); if (s) answers.add(s); }
      });
      if (answers.size === before) break;
    }
    return answers;
  }

  function loopRetry(loop, calls) {
    if (!sameRequest(calls, loop, writesIn(loop))) return null;
    const answers = derived(answersOf(calls), loop);
    const cond = ts.isForStatement(loop) ? loop.condition : loop.expression;
    const condOnAnswer = !!cond && mentions(cond, answers);
    if (!condOnAnswer && !leavesLoop(loop.statement, loop)) return null;
    let billed = condOnAnswer;
    let onError = false;
    walk(loop.statement, (n) => {
      if (isFunctionLike(n)) return false;
      if ((ts.isContinueStatement(n) || (ts.isIfStatement(n) && mentions(n.expression, answers))) && !inCatch(n, loop)) billed = true;
      if (ts.isTryStatement(n) && calls.some((c) => within(c, n.tryBlock))) {
        if (!alwaysLeaves(n.catchClause?.block)) onError = true;
        if (n.catchClause && !alwaysLeaves(n.catchClause.block) && checksAnswer(n.tryBlock, calls, answers)) billed = true;
      }
    });
    return billed ? "billed" : onError ? "error" : null;
  }

  // f(x) calling f(x) again after its paid call: same arguments (a depth counter param + 1 aside).
  function selfRetry(fn, selfCalls, paying) {
    const params = fn.parameters.map((p) => (ts.isIdentifier(p.name) ? values.symbolOf(p.name) : null));
    const same = (c) => c.arguments.every((a, i) => {
      const e = skipOuter(a);
      if (ts.isIdentifier(e)) return values.symbolOf(e) === params[i];
      return ts.isBinaryExpression(e) && ts.isIdentifier(skipOuter(e.left)) && values.symbolOf(skipOuter(e.left)) === params[i] && typeof values.constValue(e.right) === "number";
    });
    const retries = selfCalls.filter((c) => ts.isCallExpression(c) && same(c) && paying.some((p) => p.getStart() < c.getStart()));
    if (!retries.length || retries.length !== selfCalls.length) return null;
    const answers = answersOf(paying);
    const kindOf = (c) => {
      const cc = inCatch(c, fn);
      if (!cc) return "billed";
      const tryBlock = cc.parent.tryBlock;
      if (checksAnswer(tryBlock, paying, answers)) return "billed";
      return paying.some((p) => within(p, tryBlock)) ? "error" : "billed";
    };
    const kinds = retries.map(kindOf);
    return { kind: kinds.includes("billed") ? "billed" : "error", at: retries[0] };
  }

  // How many calls a bounded retry makes at most, from the comparison that bounds it.
  // shortcut: the counter is taken to start at 0 and move by 1, and an exit test to run after
  // the call (so "exit when attempt >= 2" allows 3); a start above 0 only over-counts.
  function attemptsOf(cmp, exit) {
    const c = skipOuter(cmp, { await: false });
    if (!ts.isBinaryExpression(c)) return null;
    let op = c.operatorToken.kind;
    let n = values.constValue(c.right);
    if (typeof n !== "number") {
      n = values.constValue(c.left);
      if (typeof n !== "number") return null;
      op = { [K.LessThanToken]: K.GreaterThanToken, [K.GreaterThanToken]: K.LessThanToken, [K.LessThanEqualsToken]: K.GreaterThanEqualsToken, [K.GreaterThanEqualsToken]: K.LessThanEqualsToken }[op];
    }
    const add = exit ? { [K.GreaterThanEqualsToken]: 1, [K.GreaterThanToken]: 2 }[op] : { [K.LessThanToken]: 0, [K.LessThanEqualsToken]: 1 }[op];
    return add === undefined || n + add < 1 ? null : n + add;
  }

  // ---------- SDK tool loops ----------

  function sdkLoops(paidCalls) {
    const byCtor = new Map();
    const out = [];
    for (const paid of paidCalls) cx.isolate(cx.loc(paid.node), "checking an SDK step limit", () => sdkLoop(paid));
    return out;

    function sdkLoop(paid) {
      const loop = paid.rule.loop;
      if (!loop) return;
      const [callCfg, ctorCfg] = paid.settings;
      const atCall = values.getSetting([callCfg], loop.stop_option);
      const atCtor = ctorCfg !== undefined ? values.getSetting([ctorCfg], loop.stop_option) : { status: "absent" };
      let verdict;
      let where = paid.node;
      if (atCall.status === "found") verdict = stopVerdict(atCall.value);
      else if (atCtor.status === "found") {
        verdict = stopVerdict(atCtor.value);
        where = paid.ctor;
      } else if (legacySteps(paid.settings)) verdict = { bounded: true, bound: legacySteps(paid.settings) };
      else if (atCall.status === "unknown" || atCtor.status === "unknown") {
        cx.skip({ kind: "stop-condition-not-resolved", ...cx.loc(paid.node), detail: "Part of this call's settings is built elsewhere; its step limit could not be checked." });
        return;
      } else if (loop.default_max_steps !== null) verdict = { bounded: true, bound: `SDK default: ${loop.default_max_steps} step${loop.default_max_steps === 1 ? "" : "s"}` };
      else verdict = { bounded: false, bound: null, note: "This SDK call has no default step limit." };

      if (where === paid.ctor && paid.ctor) {
        const key = paid.ctor;
        if (!byCtor.has(key)) {
          const item = { kind: "sdk-loop", node: key, fn: enclosingFunction(key), calls: [], ...verdict };
          byCtor.set(key, item);
          out.push(item);
        }
        byCtor.get(key).calls.push(paid.node);
      } else {
        out.push({ kind: "sdk-loop", node: paid.node, fn: enclosingFunction(paid.node), calls: [paid.node], ...verdict });
      }
    }
  }

  function stopVerdict(expr) {
    let limit = null;
    const seen = new Set();
    const go = (n) => {
      if (limit || !n || seen.has(n)) return;
      seen.add(n);
      if (ts.isCallExpression(n) && matchAny(values.origin(n.expression), rules.stepLimits)) {
        limit = n;
        return;
      }
      if (ts.isIdentifier(n)) {
        const d = values.definingExpr(n);
        if (d && d !== n) go(d);
        return;
      }
      ts.forEachChild(n, go);
    };
    go(expr);
    return limit ? { bounded: true, bound: `stopWhen: ${limit.getText()}` } : { bounded: false, bound: null, note: "stopWhen has no step limit (isStepCount)." };
  }

  function legacySteps(settings) {
    for (const opt of rules.legacyStepOptions) {
      const s = values.getSetting(settings.filter(Boolean), opt);
      if (s.status === "found" && typeof values.constValue(s.value) === "number") return `${opt}: ${values.constValue(s.value)}`;
    }
    return null;
  }

  return { statementLoops, recursionLoops, sdkLoops };
}
