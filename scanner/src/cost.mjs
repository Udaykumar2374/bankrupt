// Cost model (M1 to M8): prices each finding from the dated price file and builds the headline.
// Every dollar figure is { id, low, high, working }: the working lines are its arithmetic (M7).
// Two figures per request: typical (an assumed typical output, capped by the code's cap) and
// the ceiling (the cap, or the model's maximum). Rates and months use typical cost only; the
// ceiling is never multiplied by a request rate. Headline figures use confirmed findings only,
// on the dearest confirmed route; needs-review findings are priced separately.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "prices");
const DAYS = 30;
const DEFAULTS = { typical_per_day: 5, heavy_per_day: 100, input_tokens: 1000, typical_output_tokens: 500, calls_per_second: 1 };
const UNBOUNDED = new Set(["BK001", "BK002", "BK003", "BK009"]); // no per-user limit, no bound on the loop, or a key anyone can copy
// BK003 loops and BK004 retries after a billed answer repeat the call with no limit: priced per turn or attempt.
const isLoop = (f) => f.rule === "BK003" || (f.rule === "BK004" && f.retry === "billed");
const isUnbounded = (f) => UNBOUNDED.has(f.rule) || isLoop(f);
const unitName = (f) => (f.rule === "BK003" ? "loop turn" : isLoop(f) ? "attempt" : "request");
const VERDICT = { Critical: "HIGH RISK", High: "MEDIUM RISK", Medium: "LOW RISK", Advisory: "LOW RISK" }; // Low never raises it
const FROM = {
  code: "model ids named in the code",
  "env-example": "model ids in the env example files",
  config: "the \"model\" in .bankrupt.json",
};

export function loadPrices(dir = DEFAULT_DIR) {
  const file = readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort().at(-1);
  if (!file) throw new Error(`no price file in ${dir}`);
  return { file: `prices/${file}`, ...JSON.parse(readFileSync(join(dir, file), "utf8")) };
}

// $0.00035, $0.0525, $1.282, $23.47, $576.90, $1,154: 4 significant figures below $100, so the
// working lines add up; cents from $100; whole dollars from $1,000.
export function usd(x) {
  if (x === 0) return "$0";
  if (x >= 1000) return `$${Math.round(x).toLocaleString("en-US")}`;
  if (x >= 100) return `$${x.toFixed(2)}`;
  const s = x.toFixed(3 - Math.floor(Math.log10(x))).replace(/0+$/, "");
  return `$${s.split(".")[1].length >= 2 ? s : x.toFixed(2)}`;
}
const tok = (n) => n.toLocaleString("en-US");
const round = (x) => Math.round(x * 1e9) / 1e9;
const at = (l) => `${l.file}:${l.line}`;

// ["F2", "F3", "F4", "F7"] -> "F2-F4, F7": runs of three or more consecutive ids become a range.
export function idList(ids) {
  const n = [...new Set(ids)].map((id) => Number(id.slice(1))).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < n.length; i++) {
    let j = i;
    while (j + 1 < n.length && n[j + 1] === n[j] + 1) j++;
    if (j - i >= 2) out.push(`F${n[i]}-F${n[j]}`);
    else for (let k = i; k <= j; k++) out.push(`F${n[k]}`);
    i = j;
  }
  return out.join(", ");
}
const where = (c) => (c.line ? `${c.file}:${c.line}` : c.file);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const span = (m) => (m.low === m.high ? usd(m.low) : `${usd(m.low)} to ${usd(m.high)}`);

export function addCosts(report, { prices, rules, config, date }) {
  const usage = { ...DEFAULTS, ...config.usage };
  const rate = usage.calls_per_second;
  let next = 0;
  const money = (low, high, working) => ({ id: `C${++next}`, low: round(low), high: round(high), working });
  const used = new Map();
  const callAt = new Map(report.inventory.paid_calls.map((pc) => [at(pc.location), pc]));
  const maxOf = (id) => rules?.models.find((m) => m.id === id)?.max_output_tokens ?? null;

  // ---------- one paid call ----------
  const inEffect = (e) => e.effective_from <= date && (!e.effective_to || date <= e.effective_to);
  function priceOf(model) {
    const hits = prices.prices.filter((e) => e.model === model);
    return { entry: hits.find(inEffect) ?? null, other: hits.length > 0 };
  }
  const markUsed = (e) => used.set(`${e.model}|${e.effective_from}`, e);

  // One request to one model with `out` output tokens: { cost, lines }.
  function request(id, entry, out, outNote) {
    const input = usage.input_tokens;
    const tier = entry.tiers.find((t) => t.max_prompt_tokens === null || input <= t.max_prompt_tokens);
    const tiers = entry.tiers.length > 1 ? ` (prompts ${tier.max_prompt_tokens === null ? `over ${tok(entry.tiers.at(-2).max_prompt_tokens)}` : `up to ${tok(tier.max_prompt_tokens)}`} tokens)` : "";
    const a = (input * tier.input) / 1e6;
    const b = (out * tier.output) / 1e6;
    return {
      cost: a + b,
      lines: [
        `price of ${id}${tiers}: $${tier.input} input, $${tier.output} output per 1M tokens (${prices.file}, in effect ${entry.effective_from}${entry.effective_to ? ` to ${entry.effective_to}` : " onward"}, ${entry.source})`,
        `input: ${tok(input)} tokens (assumption) x $${tier.input} / 1M = ${usd(a)}`,
        `output: ${tok(out)} tokens (${outNote}) x $${tier.output} / 1M = ${usd(b)}`,
        `one request: ${usd(a)} + ${usd(b)} = ${usd(a + b)}`,
      ],
    };
  }

  // The models a call may use: [{ id, entry }] and how they were found, or { why }.
  function modelsOf(pc) {
    if (pc.model) {
      const { entry, other } = priceOf(pc.model);
      if (!entry) return { why: other ? `${pc.model} has no price in ${prices.file} in effect on ${date}` : `${pc.model} is not in ${prices.file}, so its price is unknown` };
      return { models: [{ id: pc.model, entry, max: pc.model_max_output_tokens }], info: { id: pc.model, from: "call", provider: pc.provider ?? null, candidates: [pc.model], unpriced: [] }, head: [] };
    }
    const h = pc.model_hint;
    if (!h) return { why: pc.call === "fetch" ? "the model of a fetch call is not read from its body" : "the model could not be read from the code" };
    if (!h.from) return { why: "the model is not named at the call and none was found in the code, the env example files or .bankrupt.json, and the provider is unknown too, so there is no range to price" };
    let list;
    let found;
    if (h.from === "provider-range") {
      list = prices.prices.filter((e) => e.provider === h.provider && inEffect(e)).map((e) => ({ id: e.model, entry: e }));
      found = `every current ${h.provider} model in ${prices.file}`;
      if (!list.length) return { why: `the model is not named at the call, and ${prices.file} has no current ${h.provider} model` };
    } else {
      list = h.candidates.map((c) => ({ id: c.id, entry: priceOf(c.id).entry, at: where(c) }));
      found = `${FROM[h.from]}: ${list.map((c) => `${c.id} (${c.at})`).join(", ")}`;
    }
    const priced = list.filter((c) => c.entry).map((c) => ({ ...c, max: maxOf(c.id) }));
    const unpriced = list.filter((c) => !c.entry).map((c) => c.id);
    if (!priced.length) return { why: `the model is not named at the call; ${FROM[h.from]} name ${unpriced.join(", ")}, which are not in ${prices.file} (in effect on ${date})` };
    const head = [
      `model unknown: not named at the call, so priced over ${found}`,
      ...(unpriced.length ? [`not counted, no price in ${prices.file}: ${unpriced.join(", ")}`] : []),
    ];
    return { models: priced, info: { id: null, from: h.from, provider: h.provider ?? null, candidates: priced.map((c) => c.id), unpriced }, head };
  }

  // A figure over one or several models: { low, high, working } without an id.
  function over(models, head, outOf, word) {
    const rows = models.map((m) => ({ m, ...request(m.id, m.entry, ...outOf(m)) })).sort((a, b) => a.cost - b.cost || a.m.id.localeCompare(b.m.id));
    const lo = rows[0];
    const hi = rows.at(-1);
    if (rows.length === 1) return { low: lo.cost, high: lo.cost, working: [...head, ...lo.lines] };
    return {
      low: lo.cost,
      high: hi.cost,
      working: [
        ...head,
        `cheapest, ${lo.m.id}:`, ...lo.lines.map((w) => `  ${w}`),
        `dearest, ${hi.m.id}:`, ...hi.lines.map((w) => `  ${w}`),
        `${word}: ${usd(lo.cost)} to ${usd(hi.cost)} per request`,
      ],
    };
  }

  function retriesNote(r) {
    const why = "retries fire on failed calls, which are mostly not billed, so they are not counted";
    if (!r || (r.value === null && r.from !== "run-time")) return "retries: this SDK's retry default is not verified; retries are not counted";
    if (r.from === "run-time") return `retries: ${r.setting} is set at run time at ${r.file}:${r.line}; ${why}`;
    if (r.from === "code") return `retries: ${r.setting}: ${r.value} set in code at ${r.file}:${r.line}; ${why}`;
    return `retries: the SDK retries a failed call up to ${r.value} times by default; ${why}`;
  }

  // { typical, ceiling, ceiling_why, model, retries_note } without ids, or { why }.
  function perCall(pc) {
    if (pc.endpoint) {
      const to = pc.endpoint.url ?? `a URL set at run time${pc.endpoint.env?.length ? ` (${pc.endpoint.env.join(", ")})` : ""}`;
      return { why: `the call goes to ${to}, not the provider's own API, so its price is unknown` };
    }
    const ms = modelsOf(pc);
    if (ms.why) return ms;
    ms.models.forEach((m) => markUsed(m.entry));
    const typ = usage.typical_output_tokens;
    const typNote = `typical output, an assumption`;
    const cap = pc.output_cap;
    let typicalOut;
    let ceilingOut = null; // (model) -> [tokens, note] | null
    let ceilingWhy = null;
    if (!cap) {
      typicalOut = () => [0, "this kind of call produces no output tokens"];
      ceilingOut = typicalOut;
    } else if (cap.status === "const") {
      const capAt = `${cap.file}:${cap.line}`;
      typicalOut = () => (cap.value < typ ? [cap.value, `${typNote} of ${tok(typ)} tokens, capped by the cap of ${tok(cap.value)} set in code at ${capAt}`] : [typ, `${typNote}; the cap set in code at ${capAt} is ${tok(cap.value)}`]);
      ceilingOut = () => [cap.value, `cap set in code at ${capAt}`];
    } else {
      typicalOut = () => [typ, cap.status === "runtime" ? `${typNote}; the cap is computed at run time and may be lower` : typNote];
      if (cap.status === "absent" || cap.status === "optional") {
        const noMax = ms.models.filter((m) => !m.max).map((m) => m.id);
        if (noMax.length) ceilingWhy = `there is no fixed output cap in code, and the maximum output of ${noMax.join(", ")} is not in rules/models.json`;
        else ceilingOut = (m) => [m.max, cap.status === "absent" ? "no output cap in code, so the model maximum is used" : `the cap (${cap.expr}) at ${cap.file}:${cap.line} may be undefined, so the model maximum is used`];
      } else if (cap.status === "runtime") ceilingWhy = `the output cap is computed at run time (${cap.expr}) at ${cap.file}:${cap.line}`;
      else ceilingWhy = "part of the call's settings is built elsewhere, so its output cap is unknown";
    }
    // No call outputs more than its model's maximum, whatever the cap or the typical assumption says.
    const atMost = (f) => f && ((m) => {
      const [n, note] = f(m);
      return m.max && n > m.max ? [m.max, `${note}; the model's maximum output is ${tok(m.max)} tokens, so ${tok(m.max)} is used`] : [n, note];
    });
    typicalOut = atMost(typicalOut);
    ceilingOut = atMost(ceilingOut);
    // A bounded app retry after a billed answer it rejects: one request can pay for every attempt.
    const times = (fig) => {
      const r = pc.app_retry;
      if (!fig || r?.kind !== "billed" || !(r.attempts > 1)) return fig;
      return { low: fig.low * r.attempts, high: fig.high * r.attempts, working: [...fig.working, `x ${r.attempts} attempts: the app asks again when it rejects a billed answer, at most ${r.attempts} times (${r.file}:${r.line}) = ${span({ low: fig.low * r.attempts, high: fig.high * r.attempts })}`] };
    };
    return {
      typical: over(ms.models, ms.head, typicalOut, "typical cost"),
      ceiling: ceilingOut ? times(over(ms.models, ms.head, ceilingOut, "ceiling")) : null,
      ceiling_why: ceilingWhy,
      model: ms.info,
      retries_note: retriesNote(pc.retries),
    };
  }
  const callMemo = new Map();
  const callCost = (loc) => {
    const pc = callAt.get(at(loc));
    if (!pc) return { why: "the paid call is not in the inventory" };
    if (!callMemo.has(pc)) callMemo.set(pc, perCall(pc));
    return callMemo.get(pc);
  };

  const unitOf = unitName;
  const per1000 = (m, unit) => money(m.low * 1000, m.high * 1000, [
    `1,000 ${unit}s at typical cost: 1,000 x ${span(m)} = ${span({ low: m.low * 1000, high: m.high * 1000 })}`,
    `per ${unit}: ${m.id}`,
  ]);
  const perHour = (m, unit) => {
    const n = rate * 3600;
    return money(m.low * n, m.high * n, [
      `at ${plural(rate, unit)} per second (a stated rate, not a measurement): ${tok(n)} per hour`,
      `${tok(n)} x ${span(m)} (typical cost per ${unit}, ${m.id}) = ${span({ low: m.low * n, high: m.high * n })}`,
    ]);
  };

  // ---------- each finding ----------
  for (const f of report.findings) {
    const c = { unit: isLoop(f) ? unitName(f) : "call", model: null, typical: null, ceiling: null, ceiling_why: null, per_1000: null, per_hour: null, unbounded: isUnbounded(f), retries_note: null, why_not: null };
    if (f.rule === "BK009") {
      c.why_not = "anyone who copies the key can call the provider directly, with any model and as often as the account allows, so there is no upper limit";
    } else if (isLoop(f)) {
      const parts = f.calls.filter((l) => callAt.has(at(l))).map((l) => ({ l, c: callCost(l) }));
      const ok = parts.filter((p) => !p.c.why);
      if (!ok.length) c.why_not = parts[0]?.c.why ?? "the paid calls in this loop are reached through other functions, so a turn is not priced";
      else {
        const low = ok.reduce((s, p) => s + p.c.typical.low, 0);
        const high = ok.reduce((s, p) => s + p.c.typical.high, 0);
        c.typical = money(low, high, [
          ...ok.flatMap((p) => [`paid call at ${at(p.l)}:`, ...p.c.typical.working.map((w) => `  ${w}`)]),
          ...(ok.length > 1 ? [`one turn: ${ok.map((p) => span(p.c.typical)).join(" + ")} = ${span({ low, high })}`] : []),
          ...(ok.length < parts.length ? [`not counted: ${parts.filter((p) => p.c.why).map((p) => `${at(p.l)} (${p.c.why})`).join("; ")}`] : []),
          `${unitName(f)}s per request: no upper limit`,
        ]);
        c.ceiling_why = f.rule === "BK003" ? "the loop has no upper bound on turns, so one request has no upper limit" : "the retry has no maximum on attempts, so one request has no upper limit";
        c.model = ok.length === 1 ? ok[0].c.model : null;
        c.retries_note = ok[0].c.retries_note;
      }
    } else {
      // A BK004 retry after errors is priced as one call of the call it repeats.
      const k = callCost(f.rule === "BK004" && f.calls.length ? f.calls[0] : f.location);
      if (k.why) c.why_not = k.why;
      else {
        c.typical = money(k.typical.low, k.typical.high, k.typical.working);
        c.ceiling = k.ceiling ? money(k.ceiling.low, k.ceiling.high, k.ceiling.working) : null;
        c.ceiling_why = k.ceiling_why;
        c.model = k.model;
        c.retries_note = k.retries_note;
      }
    }
    if (c.unbounded && c.typical) {
      c.per_1000 = per1000(c.typical, unitOf(f));
      c.per_hour = perHour(c.typical, unitOf(f));
    }
    f.cost = c;
  }

  // ---------- headline: the dearest confirmed route ----------
  // A route costs the sum of the paid calls on its path: every paid call any entry point's
  // path reaches, plus the calls of its findings. A request may not run them all.
  const reachedBy = new Map();
  for (const pc of report.inventory.paid_calls) {
    for (const e of pc.reached_from ?? []) reachedBy.set(at(e), [...(reachedBy.get(at(e)) ?? []), pc.location]);
  }
  function routeSum(fs, name) {
    const locs = new Map();
    for (const f of fs) for (const l of f.rule === "BK003" || f.rule === "BK004" ? f.calls : [f.location]) if (callAt.has(at(l))) locs.set(at(l), l);
    if (fs[0].entry) for (const l of reachedBy.get(at(fs[0].entry)) ?? []) locs.set(at(l), l);
    const parts = [...locs.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line).map((l) => ({ l, c: callCost(l) }));
    const ok = parts.filter((p) => !p.c.why);
    if (!ok.length) return { typical: null, ceiling: null, calls: parts.length };
    const label = (p) => {
      const f = fs.find((x) => at(x.location) === at(p.l));
      return `paid call at ${at(p.l)}${f ? ` (${f.id})` : ""}${p.c.model?.id ? `, ${p.c.model.id}` : ""}`;
    };
    const skipped = parts.filter((p) => p.c.why).map((p) => `not priced, not added: ${at(p.l)} (${p.c.why})`);
    const figure = (k, word) => {
      if (ok.some((p) => !p.c[k])) return null;
      if (ok.length === 1) {
        const f = fs.find((x) => at(x.location) === at(ok[0].l) && x.cost[k]);
        if (f && !skipped.length) return f.cost[k];
        return money(ok[0].c[k].low, ok[0].c[k].high, [`${label(ok[0])}: ${span(ok[0].c[k])}`, ...skipped, ...ok[0].c[k].working]);
      }
      const low = ok.reduce((s, p) => s + p.c[k].low, 0);
      const high = ok.reduce((s, p) => s + p.c[k].high, 0);
      return money(low, high, [
        `${name}: ${plural(ok.length, "paid call")} on its path, ${word} of each added (a request may not run them all)`,
        ...ok.map((p) => `${label(p)}: ${span(p.c[k])}`),
        ...skipped,
        `sum: ${ok.map((p) => span(p.c[k])).join(" + ")} = ${span({ low, high })}`,
      ]);
    };
    return { typical: figure("typical", "typical cost"), ceiling: figure("ceiling", "ceiling"), calls: parts.length };
  }
  const routeName = (r) => (r.entry ? `${r.entry.route} (${at(r.entry)})` : `${at(r.location)} (no entry point)`);
  function routesOf(list) {
    const byRoute = new Map();
    for (const f of list) {
      const key = f.entry ? `${at(f.entry)} ${f.entry.route}` : at(f.location);
      if (!byRoute.has(key)) byRoute.set(key, []);
      byRoute.get(key).push(f);
    }
    return [...byRoute.values()].map((fs) => {
      const priced = fs.filter((f) => f.cost.typical);
      // The route is named after its dearest finding, and priced at the sum of its paid calls.
      const top = priced.reduce((a, b) => (!a || b.cost.typical.high > a.cost.typical.high ? b : a), null);
      const loop = fs.some(isLoop);
      const sum = routeSum(fs, fs[0].entry ? `route ${fs[0].entry.route}` : `${at(fs[0].location)}`);
      return {
        entry: fs[0].entry,
        location: (top ?? fs[0]).location,
        finding: top?.id ?? null,
        findings: fs.map((f) => f.id),
        unbounded: fs.some((f) => f.cost.unbounded),
        loop,
        typical: sum.typical,
        ceiling: loop ? null : sum.ceiling,
        calls: sum.calls,
      };
    }).sort((a, b) => (b.typical?.high ?? -1) - (a.typical?.high ?? -1) || routeName(a).localeCompare(routeName(b)));
  }

  function headline(list, label) {
    if (!list.length) return null;
    const routes = routesOf(list);
    const top = routes.find((r) => r.typical) ?? null;
    const unpriced = list.filter((f) => !f.cost.typical).map((f) => ({ finding: f.id, rule: f.rule, file: f.location.file, line: f.location.line, why: f.cost.why_not }));
    const use = (perDay, name) => {
      if (!top) return null;
      const n = perDay * DAYS;
      const t = top.typical;
      return money(n * t.low, n * t.high, [
        `${name}: ${perDay} requests per day (assumption) x ${DAYS} days = ${tok(n)} requests per month, all on the dearest ${label} route`,
        `dearest route: ${routeName(top)}, ${span(t)} per request at typical cost (${top.calls > 1 ? `the sum of ${top.calls} paid calls on its path, ` : ""}${t.id})`,
        `${tok(n)} x ${span(t)} = ${span({ low: n * t.low, high: n * t.high })}`,
      ]);
    };
    return {
      route: top && { entry: top.entry, location: top.location, finding: top.finding },
      routes,
      priced: list.length - unpriced.length,
      unpriced,
      typical: use(usage.typical_per_day, "typical use"),
      heavy: use(usage.heavy_per_day, "heavy use"),
      worst: worst(list, routes, label),
      worst_request: worstRequest(list, routes),
    };
  }

  function worst(list, routes, label) {
    const open = list.filter((f) => f.cost.unbounded);
    if (open.length) {
      const paths = new Set(open.map((f) => `${at(f.location)}|${f.entry ? at(f.entry) : "-"}`)).size;
      const r = routes.find((x) => x.unbounded && x.typical);
      if (!r) return { unbounded: true, paths, route: null, per_1000: null, per_hour: null, ceiling: null, money: null, why: "none of the unlimited paths could be priced" };
      const unit = r.loop ? (r.findings.some((id) => list.find((f) => f.id === id)?.rule === "BK003") ? "loop turn" : "attempt") : "request";
      // Per turn: the paid calls inside the loop, not every call on the route.
      const turn = r.loop ? list.find((f) => r.findings.includes(f.id) && isLoop(f) && f.cost.typical) : null;
      const each = turn ? turn.cost.typical : r.typical;
      const per_1000 = per1000(each, unit);
      per_1000.working.unshift(`dearest ${label} route with no per-user limit or no loop bound: ${routeName(r)}`);
      const per_hour = perHour(each, unit);
      per_hour.working.unshift(`dearest ${label} route with no per-user limit or no loop bound: ${routeName(r)}`);
      return { unbounded: true, paths, route: { entry: r.entry, location: r.location, finding: r.finding }, per_1000, per_hour, ceiling: r.ceiling, money: null, why: null };
    }
    // Every path has a per-user limit: a user at that limit on every route, for a month, at typical cost.
    // A request to a route runs every paid call on its path, as in heavy use: the route's sum, not one call's.
    const lines = [];
    let low = 0;
    let high = 0;
    const why = [];
    const sizeUnknown = new Map(); // limit name -> findings behind it: said once for all of them
    const noLimit = [];
    for (const r of routes) {
      const fs = r.findings.map((id) => list.find((f) => f.id === id));
      const f = fs.find((x) => x.rate_limit) ?? fs[0];
      const lim = fs.every((x) => x.rate_limit) ? f.rate_limit : null;
      if (!lim) noLimit.push(...fs.filter((x) => !x.rate_limit).map((x) => x.id));
      else if (lim.why) sizeUnknown.set(lim.name, [...(sizeUnknown.get(lim.name) ?? []), ...r.findings]);
      else if (!r.typical) why.push(`${idList(r.findings)} ${r.findings.length === 1 ? "is" : "are"} not priced: ${fs.find((x) => !x.cost.typical)?.cost.why_not ?? "a paid call on the route is not priced"}`);
      else {
        const n = lim.count * ((DAYS * 86400) / lim.seconds);
        const t = r.typical;
        low += n * t.low;
        high += n * t.high;
        lines.push(
          `${routeName(r)}: ${lim.count} requests per ${lim.seconds} seconds (per-user limit, ${lim.library}, at ${at(lim.location)}) x ${tok(DAYS * 86400)} seconds in ${DAYS} days / ${lim.seconds} = ${tok(n)} requests per month`,
          `  ${tok(n)} x ${span(t)} (typical cost per request${r.calls > 1 ? `, the sum of ${r.calls} paid calls on its path` : ""}, ${t.id}) = ${span({ low: n * t.low, high: n * t.high })}`,
        );
      }
    }
    const have = (ids) => `${idList(ids)} ${ids.length === 1 ? "has" : "have"}`;
    if (noLimit.length) why.unshift(`${have(noLimit)} no per-user limit the scanner can see`);
    for (const [name, ids] of [...sizeUnknown].reverse()) why.unshift(`${have(ids)} a per-user limit (${name}), but the scanner cannot tell how many requests it allows`);
    if (why.length) return { unbounded: false, paths: routes.length, route: null, per_1000: null, per_hour: null, ceiling: null, money: null, why: why.join("; ") };
    if (routes.length > 1) lines.push(`sum over ${routes.length} routes: ${span({ low, high })}`);
    return { unbounded: false, paths: routes.length, route: null, per_1000: null, per_hour: null, ceiling: null, money: money(low, high, lines), why: null };
  }

  // One request to a route runs every paid call on its path: the route's ceiling.
  function worstRequest(list, routes) {
    const loop = list.find(isLoop);
    if (loop) return { unbounded: true, kind: loop.rule === "BK003" ? "loop" : "retry", finding: loop.id, file: loop.location.file, line: loop.location.line, money: null };
    const capped = routes.filter((r) => r.ceiling);
    if (!capped.length) return null;
    const top = capped.reduce((a, b) => (b.ceiling.high > a.ceiling.high ? b : a));
    return { unbounded: false, finding: top.finding, file: top.location.file, line: top.location.line, money: top.ceiling };
  }

  const confirmed = report.findings.filter((f) => f.tier === "confirmed");
  const review = report.findings.filter((f) => f.tier !== "confirmed");
  const h = headline(confirmed, "confirmed");
  const ifConfirmed = review.length ? headline(report.findings, "confirmed or needs-review") : null;
  const RANK = ["Critical", "High", "Medium", "Advisory"];
  const top = confirmed.map((f) => f.severity).filter((s) => RANK.includes(s)).sort((a, b) => RANK.indexOf(a) - RANK.indexOf(b))[0];

  // Prices change: past 90 days the report warns that the file may be out of date.
  const ageDays = Math.round((Date.parse(date) - Date.parse(prices.collected)) / 864e5);
  const compare = (m, price) => (!m ? "not priced" : m.high <= price ? "covered" : m.low > price ? "exceeds" : "may exceed");
  report.cost = {
    date,
    // Never a claim that the app is safe: with nothing serious confirmed and nothing open, the verdict is about
    // what was checked only, and the report says what was not. INCOMPLETE while anything is open.
    verdict: top ? VERDICT[top] : review.length || report.coverage.incomplete ? "INCOMPLETE" : confirmed.length ? "NO CONFIRMED SERIOUS LEAKS" : "NO CONFIRMED LEAKS",
    headline: h,
    if_confirmed: ifConfirmed,
    plans: config.plans.map((p) => ({
      name: p.name,
      price: p.price,
      typical: compare(h?.typical, p.price),
      heavy: compare(h?.heavy, p.price),
      worst: !h ? "not priced" : h.worst.unbounded ? "no upper limit" : compare(h.worst.money, p.price),
    })),
    assumptions: {
      ...usage,
      days_per_month: DAYS,
      from_config: Object.keys(config.usage).length > 0,
      model: config.model ?? null,
      note: "Typical and heavy use, input size, typical output and the stated rate are assumptions, not measurements. Change them in .bankrupt.json \"usage\".",
      retries: "SDK retries fire on failed calls, which are mostly not billed, so they are not counted. An app-level retry after a billed answer it rejects multiplies the ceiling of one request by its attempts; with no maximum it is BK004, with no upper limit.",
      unknown_model: "When the code does not name the model at the call, the .bankrupt.json \"model\" is used; failing that, model ids named in the code, then in env example files; failing those, the call is priced as a range over its provider's current models and labelled model unknown.",
    },
    prices: {
      file: prices.file,
      collected: prices.collected,
      age_days: ageDays,
      stale: ageDays > 90 ? `Prices are ${ageDays} days old (collected ${prices.collected}); providers change prices, so check for a newer bankrupt with a newer price file.` : null,
      used: [...used.values()].sort((a, b) => a.model.localeCompare(b.model) || a.effective_from.localeCompare(b.effective_from))
        .map((e) => ({ provider: e.provider, model: e.model, effective_from: e.effective_from, effective_to: e.effective_to, tiers: e.tiers, source: e.source })),
    },
    statement: "All dollar figures are estimates under the assumptions above, not predictions of a bill. The scan is not a guarantee that the app is safe: it reports only what it can see in the code.",
  };
  return report;
}
