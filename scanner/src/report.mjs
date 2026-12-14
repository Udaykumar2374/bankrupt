// Text and JSON reports (S14). Both are built from the same report object.
// The default text fits about 40 lines: verdict, coverage warning, headline, findings (one to
// three lines each), review items (one line each), two lines of assumptions, the estimate
// statement and how to see more. toText(r, { explain: "all" }) adds the full arithmetic, every
// assumption, the review details and the skipped list; { explain: "F3" } shows one finding
// (also "3", or a rule id such as "BK003" for every finding of that rule). JSON keeps everything.
import { createHash } from "node:crypto";
import { idList, usd } from "./cost.mjs";

const at = (l) => `${l.file}:${l.line}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const range = (m) => (m.low === m.high ? usd(m.low) : `${usd(m.low)} - ${usd(m.high)}`);
const fig = (m, unit = "") => `${range(m)}${unit} [${m.id}]`;
const rank = ["Critical", "High", "Medium", "Low", "Advisory"];
const MAX_FINDINGS = 5;
const MAX_ITEMS = 5;
const PLAN = { covered: "within the price", "may exceed": "may exceed the price", exceeds: "exceeds the price", "not priced": "not priced", "no upper limit": "no upper limit" };

export const toJSON = (r) => `${JSON.stringify(r, null, 2)}\n`;

const routeName = (x) => (x.entry ? `${x.entry.route}, ${at(x.entry)}` : `${at(x.location)}, no entry point`);
const ordered = (r) => {
  const confirmed = r.findings.filter((f) => f.tier === "confirmed").sort((a, b) => rank.indexOf(a.severity) - rank.indexOf(b.severity) || num(a) - num(b));
  return {
    serious: confirmed.filter((f) => f.severity !== "Low"),
    tighten: confirmed.filter((f) => f.severity === "Low"),
    review: r.findings.filter((f) => f.tier !== "confirmed").sort((a, b) => num(a) - num(b)),
  };
};
const num = (f) => Number(f.id.slice(1));
// Where a model not named at the call came from: "model unknown, any openai model" or "model unknown; in .env.example: gpt-6.1-terra".
const SOURCE = { code: "named in the code", "env-example": "in env example files", config: "from .bankrupt.json", "provider-range": null };
function modelLabel(m) {
  const list = m.candidates.length <= 2 ? m.candidates.join(", ") : `${m.candidates.length} models`;
  return SOURCE[m.from] ? `model unknown; ${SOURCE[m.from]}: ${list}` : `model unknown, any current ${m.provider} model`;
}

// ---------- default ----------

function top(r, out, all = false) {
  const s = r.stats;
  const c = r.cost;
  const miss = r.packages.missing;
  out.push(`BANKRUPTCY REPORT   ${r.project}   ${c.date}`);
  out.push(`${s.files} files, ${s.entries} entries, ${s.paid_calls} paid calls, ${s.loops} loops` +
    (r.packages.installed || !all ? "" : ` (packages not installed: ${miss.join(", ")})`));
  if (r.coverage.incomplete) out.push(`SCAN INCOMPLETE: ${r.coverage.note}`);
  const bySeverity = Object.entries(s.severity).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ");
  const counts = `${plural(s.confirmed, "confirmed finding")}${bySeverity ? `: ${bySeverity}` : ""}`;
  const cv = r.coverage;
  const noRoute = cv.reachable_no_route ? `${plural(cv.reachable_no_route, "paid call")} decided reachable with no route named` : null;
  const mostUnlinked = cv.incomplete && (cv.unlinked + (cv.reachable_no_route ?? 0)) * 2 > cv.paid_calls - cv.not_reachable - cv.in_browser;
  const unreadPaid = (cv.not_read_code ?? []).filter((x) => x.paid_sdk?.length).length;
  const unread = unreadPaid ? `${plural(unreadPaid, "local package")} that use${unreadPaid === 1 ? "s" : ""} a paid SDK not read` : null;
  const unlinked = [mostUnlinked ? `${cv.unlinked} of ${cv.paid_calls} paid calls not linked to an entry point` : null, noRoute, unread].filter(Boolean).join("; ") || null;
  if (c.verdict === "INCOMPLETE") {
    const open = [cv.files_scanned ? null : "no JavaScript or TypeScript files to scan", s.needs_review ? `${plural(s.needs_review, "finding")} need${s.needs_review === 1 ? "s" : ""} review` : null, unlinked].filter(Boolean);
    out.push(`Verdict: INCOMPLETE: ${open.join("; ")}   (${counts})`);
  } else {
    const scoped = /^NO CONFIRMED/.test(c.verdict) ? " in what was checked" : "";
    out.push(`Verdict: ${c.verdict}${scoped}   (${counts}; ${s.needs_review ? `${s.needs_review} more need${s.needs_review === 1 ? "s" : ""} review` : "none needs review"}${unlinked ? `; ${unlinked}` : ""})`);
    if (scoped) checkedLines(cv, out);
  }
  if (r.packages.note) out.push(`NOTE: ${r.packages.note}`);
  for (const n of r.notes) out.push(`NOTE: ${n}`);
  if (c.prices.stale) out.push(`NOTE: ${c.prices.stale}`);
  const left = notChecked(r);
  if (left) out.push(`NOT CHECKED: ${left}; --explain lists ${/;/.test(left) ? "them" : "it"}.`);
  out.push("");
}

// What the scan left out, in one line, so the default report never hides it: the detail is in --explain.
function notChecked(r) {
  const sk = r.coverage.skipped_files;
  const of = (k) => r.skipped.filter((x) => x.kind === k);
  const langs = [...new Set(of("unsupported-file").map((x) => x.language))].join(", ");
  const configs = [...new Set(of("config-error").map((x) => x.file))];
  return [
    of("file-limit-reached").length ? `${sk.over_limit ? `${plural(sk.over_limit, "source file")} ` : "files "}past the file limit` : null,
    sk.too_large ? `${plural(sk.too_large, "file")} too large to read` : null,
    sk.unsupported ? `${plural(sk.unsupported, `${langs} file`)} (not scanned yet)` : null,
    of("unreadable").length ? `${plural(of("unreadable").length, "folder")} that could not be read` : null,
    ...configs.map((f) => `${plural(of("config-error").filter((x) => x.file === f).length, "problem")} in ${f}, so settings in it may not apply`),
    of("tsconfig-error").length ? "tsconfig.json could not be read, so path aliases may not resolve" : null,
    of("parse-error").length ? `${plural(of("parse-error").length, "file")} with syntax errors` : null,
    of("internal-error").length ? `${plural(of("internal-error").length, "scanner error")}` : null,
  ].filter(Boolean).join("; ");
}

// With no serious leak confirmed, what the scanner checked and what it did not: never a claim that the app is safe.
function checkedLines(cv, out) {
  const rt = cv.routes;
  const pool = cv.paid_calls - cv.not_reachable - cv.in_browser;
  const rest = `${plural(rt.without_paid_calls, "more route")} reach${rt.without_paid_calls === 1 ? "es" : ""} no paid call`;
  out.push(pool
    ? `  Checked: ${cv.linked} of ${plural(pool, "paid call")} traced to ${plural(rt.to_paid_calls, "route")}, checked for sign-in and a per-user limit; ${rest}.`
    : `  Checked: no paid call a user can reach was found; ${rest}.`);
  const code = (cv.not_read_code ?? []).map((x) => x.name);
  const names = code.length > 6 ? `${code.slice(0, 5).join(", ")} and ${code.length - 5} more` : code.join(", ");
  out.push(`  Not checked: ${plural(cv.unlinked, "paid call")} no route reaches; ${plural(rt.not_read.length, "route")} whose handler the scanner could not read; ${code.length ? `local code not read: ${names}; ` : ""}paid services the rules do not cover.`);
  const own = (cv.user_key ?? 0) + (cv.user_pays ?? 0);
  if (own) out.push(`  Paid with each user's own API key, so not your cost and not checked: ${plural(own, "paid call")}${cv.user_pays ? ` (${cv.user_pays} decided in .bankrupt.json "user_pays")` : ""}.`);
}

// The cost of one finding in one line: typical per request, ceiling, and for unlimited paths
// per 1,000 and per hour. With ids ([Cn]) in --explain.
function costLine(f, rate, ids) {
  const c = f.cost;
  if (!c) return null;
  if (!c.typical) return `not priced: ${c.why_not}`;
  const m = (x) => (ids ? fig(x) : range(x));
  const [one, many] = { "loop turn": ["a turn", "turn"], attempt: ["an attempt", "attempt"] }[c.unit] ?? ["a request", "request"];
  const model = c.model ? (c.model.id ?? modelLabel(c.model)) : null;
  const capped = c.ceiling && c.ceiling.low === c.typical.low && c.ceiling.high === c.typical.high;
  const ceiling = !c.ceiling ? (many !== "request" ? `, no upper limit on ${many}s` : "") : capped ? (ids ? `, which is also its ceiling [${c.ceiling.id}]` : ", which is also its ceiling") : `, up to ${m(c.ceiling)} for one request`;
  const parts = [`${model ? `${model}: ` : ""}${m(c.typical)} ${one}${ceiling}`];
  if (c.per_1000) parts.push(`${m(c.per_1000)} per 1,000 ${many}s, ${m(c.per_hour)} an hour at ${rate} ${many}${rate === 1 ? "" : "s"} a second`);
  return parts.join("; ");
}

function headlineLines(out, h, c, pad, ids) {
  const m = (x) => (ids ? fig(x) : range(x));
  const a = c.assumptions;
  out.push(`${pad}typical use   ${h.typical ? `${m(h.typical)} per month   (${a.typical_per_day} requests a day)` : "not priced"}`);
  out.push(`${pad}heavy use     ${h.heavy ? `${m(h.heavy)} per month   (${a.heavy_per_day} requests a day)` : "not priced"}`);
  const w = h.worst;
  if (w.unbounded) {
    const unit = w.per_1000?.working.some((x) => x.includes("loop turn")) ? ["turns", "turn"] : w.per_1000?.working.some((x) => x.includes("1,000 attempts")) ? ["attempts", "attempt"] : ["requests", "request"];
    out.push(`${pad}worst case    no upper limit (${plural(w.paths, "path")} with no per-user limit or no loop bound)${w.per_1000 ? "" : `: ${w.why}`}`);
    if (w.per_1000) {
      const rate = a.calls_per_second;
      out.push(`${pad}              ${m(w.per_1000)} per 1,000 ${unit[0]}${w.ceiling ? `, up to ${m(w.ceiling)} for one request` : ""}, ${m(w.per_hour)} an hour at ${rate} ${unit[1]}${rate === 1 ? "" : "s"} a second${w.route && w.route.finding !== h.route?.finding ? ` (${routeName(w.route)})` : ""}`);
    }
  } else out.push(`${pad}worst case    ${w.money ? `${m(w.money)} per month, at the per-user limits found in code` : `not priced: ${w.why}`}`);
  const r = h.worst_request;
  if (r && (r.unbounded || r.finding !== h.route?.finding || !w.unbounded)) {
    out.push(`${pad}worst single request: ${r.unbounded ? `no upper limit (${r.kind ?? "loop"}, ${r.finding} at ${r.file}:${r.line})` : `${m(r.money)} (${r.finding} at ${r.file}:${r.line})`}`);
  }
}

function headline(r, out, ids) {
  const c = r.cost;
  const h = c.headline;
  const s = r.stats;
  if (!h) {
    out.push(s.paid_calls ? "No confirmed findings, so there are no headline figures." : "No paid calls found, so there is nothing to price.");
    out.push("");
    return;
  }
  const who = c.plans.length === 1 ? `A user on your ${c.plans[0].name} plan ($${c.plans[0].price} a month)` : "A user";
  out.push(h.route ? `${who} could cost you, on the dearest confirmed route (${routeName(h.route)}):` : `${who} could cost you:`);
  headlineLines(out, h, c, "  ", ids);
  if (h.unpriced.length) out.push(`  not priced: ${plural(h.unpriced.length, "confirmed finding")}${ids ? "" : " (--explain says why)"}`);
  if (ids) for (const u of h.unpriced) out.push(`    ${u.finding} ${u.rule} at ${u.file}:${u.line}: ${u.why}`);
  out.push("");
  if (c.plans.length) {
    out.push("PLANS (from .bankrupt.json)");
    for (const p of c.plans) out.push(`  ${p.name}, $${p.price} a month: typical use ${PLAN[p.typical]}; heavy use ${PLAN[p.heavy]}; worst case ${PLAN[p.worst]}`);
    out.push("");
  }
}

const byReview = (f) => (f.linked_by_review ? " (path linked by review)" : "");
const ipNote = (f) => (f.limiter?.key === "ip" ? `note: limited by IP address only (${at(f.limiter)}), not by user` : null);
// "a.ts:18, 40; b.ts:11": the lines of a group of findings, by file.
const where = (fs) => {
  const byFile = new Map();
  for (const f of fs) byFile.set(f.location.file, [...new Set([...(byFile.get(f.location.file) ?? []), f.location.line])]);
  return [...byFile].map(([file, lines]) => `${file}:${lines.join(", ")}`).join("; ");
};
// Findings that differ only in their line (same rule, severity, route, cost, notes shown and fix) are one entry.
function entries(list, rate) {
  const groups = new Map();
  for (const f of list) {
    const k = [f.rule, f.severity, f.entry ? `${at(f.entry)} ${f.entry.route}` : "-", !!f.linked_by_review, costLine(f, rate, false), ipNote(f), f.fix].join("|");
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  return [...groups.values()];
}

function brief(out, fs, rate) {
  const f = fs[0];
  out.push(`  ${idList(fs.map((x) => x.id))}  ${f.severity.toUpperCase()}  ${f.rule}  ${f.title}: ${where(fs)}${f.entry ? `  <- ${f.entry.route}${byReview(f)}` : ""}`);
  const cost = costLine(f, rate, false);
  if (cost) out.push(`      ${cost}`);
  if (ipNote(f)) out.push(`      ${ipNote(f)}`);
  out.push(`      fix: ${f.fix}`);
}

export function toText(r, opts = {}) {
  return sealed(opts.explain === "all" ? explainAll(r) : opts.explain ? explainOne(r, opts.explain) : plain(r));
}

// The last line lets anyone check a copy of the report: how many lines are above it, and the first 8
// hex digits of the SHA-256 of those lines (each ending in a newline).
export function sealed(text) {
  const body = text.endsWith("\n") ? text : `${text}\n`;
  const n = body.split("\n").length - 1;
  return `${body}End of report: ${n} lines above, checksum ${createHash("sha256").update(body).digest("hex").slice(0, 8)}.\n`;
}

function plain(r) {
  const out = [];
  const c = r.cost;
  const s = r.stats;
  const rate = c.assumptions.calls_per_second;
  const { serious, tighten, review } = ordered(r);
  top(r, out);
  headline(r, out, false);

  if (!s.paid_calls) {
    out.push("No paid calls found. Looked for:");
    for (const x of r.looked_for) out.push(`  ${x.name} (${x.package}): ${x.calls.join(", ")}`);
    out.push("");
  }

  let room = MAX_FINDINGS; // entries, not findings: a group of identical findings takes one
  for (const [title, list, why] of [["CONFIRMED FINDINGS", serious, ""], ["WORTH TIGHTENING", tighten, ", which do not raise the verdict"]]) {
    if (!list.length) continue;
    out.push(`${title} (${list.length}${why})`);
    const shown = entries(list, rate).slice(0, Math.max(room, 1));
    for (const fs of shown) brief(out, fs, rate);
    room -= shown.length;
    const rest = list.length - shown.flat().length;
    if (rest) out.push(`  and ${rest} more (--explain lists them all)`);
    out.push("");
  }

  if (review.length) {
    out.push(`NEEDS REVIEW (${plural(review.length, "finding")}, in ${plural(r.review_items.length, "review item")})`);
    for (const it of r.review_items.slice(0, MAX_ITEMS)) out.push(`  ${it.id}  ${itemLine(it)}`);
    if (r.review_items.length > MAX_ITEMS) out.push(`  and ${r.review_items.length - MAX_ITEMS} more review items`);
    out.push("");
  }
  acceptedList(r, out);
  if (!r.findings.length && s.paid_calls) {
    out.push("No findings.");
    out.push("");
  }

  const a = c.assumptions;
  out.push(`Assumptions: ${a.typical_per_day} requests a day for a typical user, ${a.heavy_per_day} for a heavy one; ${a.input_tokens.toLocaleString("en-US")} input and ${a.typical_output_tokens.toLocaleString("en-US")} output tokens a request (less where the code caps it); ${a.calls_per_second} request${a.calls_per_second === 1 ? "" : "s"} a second where nothing limits it.`);
  out.push(`  Prices from ${c.prices.file} (collected ${c.prices.collected}), in effect on ${c.date}. These are assumptions, not measurements: change them in .bankrupt.json "usage".`);
  const ranged = r.findings.filter((f) => f.cost?.model && !f.cost.model.id && f.cost.model.candidates.length > 1);
  if (ranged.length) {
    const n = ranged.length;
    out.push(`  Model unknown for ${plural(n, "finding")}, so ${n === 1 ? "its price is a range" : "their prices are ranges"}: set "model" in .bankrupt.json to the model you use, for example "model": "${ranged[0].cost.model.candidates[0]}".`);
  }
  out.push("All figures are estimates, not a bill. The scan is not a guarantee that the app is safe: it reports only what it can see in the code.");
  out.push(`More: --explain shows the arithmetic, every assumption, the review details and what was skipped; --explain F1 shows one finding; --json has everything.`);
  return `${out.join("\n")}\n`;
}

const itemLine = (it) => `${it.function} (${at(it)}): ${plural(it.findings.length, "finding")} ${it.routes ? `on ${plural(it.routes, "route")}` : "that no route reaches"}`;

// R7: findings accepted in .bankrupt.json, with their reasons.
function acceptedList(r, out) {
  if (!r.accepted?.length) return;
  out.push(`ACCEPTED (${r.accepted.length}, from .bankrupt.json)`);
  for (const a of r.accepted) out.push(`  ${a.rule} ${a.severity.toUpperCase()} ${at(a.location)}${a.entry ? `  <- ${a.entry.route}` : ""}: ${a.reason}`);
  out.push("");
}

// --review: what the agent reads to review each item (R9), and nothing else.
export function toReview(r) {
  // While the scan is incomplete, unlinked calls no review item covers are listed too, to decide by file:line.
  const listed = new Set(r.review_items.flatMap((it) => it.look_at.map(at)));
  const loose = r.coverage.incomplete ? r.inventory.paid_calls.filter((pc) => !pc.reached_from.length && !pc.review && !listed.has(at(pc.location))) : [];
  if (!r.review_items.length && !loose.length) return "No review items.\n";
  const byId = new Map(r.findings.map((f) => [f.id, f]));
  const out = r.review_items.length ? [`${plural(r.review_items.length, "review item")}. For each, read only the lines under read:, then decide.`, ""] : [];
  for (const it of r.review_items) {
    out.push(`${it.id}  ${it.function}`);
    out.push(`  ref: ${it.ref}${it.declare ? `, defined at ${at(it)} (a function: can be declared in .bankrupt.json "guards")` : ""}`);
    const byWhat = new Map();
    for (const x of it.look_at) byWhat.set(x.what, [...(byWhat.get(x.what) ?? []), at(x)]);
    for (const [what, lines] of byWhat) out.push(`  read: ${lines.join(", ")}\n    ${what}`);
    const fs = it.findings.map((id) => byId.get(id));
    out.push(`  findings: ${fs.map((f) => `${f.id} ${f.rule} at ${at(f.location)}${f.entry ? ` <- ${f.entry.route}` : ""}`).join("; ")}`);
    out.push("");
  }
  if (loose.length) {
    out.push(`UNLINKED PAID CALLS (${loose.length})`, "  No finding, but the scan is incomplete until each is decided reachable or unreachable by users.");
    for (const pc of loose) {
      out.push(`  ref: ${at(pc.location)}\n    read: ${at(pc.location)}\n    No entry point the scanner found reaches this ${pc.service} call. Check whether a user can trigger it, and name the route or server function that does.`);
      for (const x of pc.references ?? []) out.push(`    read: ${at(x)}\n      ${x.what}`);
    }
    out.push("");
  }
  return `${out.join("\n")}`;
}

// ---------- --explain ----------

function block(out, f, rate) {
  out.push(`${f.id}  [${f.severity.toUpperCase()}] ${f.rule}  ${f.title}  (${f.tier}, confidence: ${f.confidence})`);
  out.push(`  ${at(f.location)}${f.entry ? `  <- ${f.entry.route} at ${at(f.entry)}${byReview(f)}` : ""}`);
  if (f.path.length) out.push(`  path: ${f.path.map(at).join(" -> ")}`);
  if (f.model) out.push(`  model: ${f.model.id}${f.model.max_output_tokens ? ` (max output ${f.model.max_output_tokens} tokens)` : ""}`);
  if (f.cap) out.push(`  cap: ${f.cap.value ?? "not a fixed number"} at ${at(f.cap)}`);
  if (f.limiter) out.push(`  limiter: ${f.limiter.library} keyed by ${f.limiter.key} at ${at(f.limiter)}`);
  if (f.rate_limit) out.push(`  per-user limit: ${f.rate_limit.why ?? `${f.rate_limit.count} requests per ${f.rate_limit.seconds} seconds`} (${f.rate_limit.library} at ${at(f.rate_limit.location)})`);
  if (f.proxy_guard) out.push(`  proxy check: ${at(f.proxy_guard)}`);
  if (f.endpoint) out.push(`  endpoint: ${f.endpoint.url ?? `set at run time${f.endpoint.env.length ? ` (${f.endpoint.env.join(", ")})` : ""}`}, client at ${at(f.endpoint.client)}`);
  if (f.calls.length) out.push(`  paid calls in loop: ${f.calls.map(at).join(", ")}`);
  if (f.other_entries.length) out.push(`  also reached from: ${f.other_entries.map(at).join(", ")}`);
  for (const n of f.notes) out.push(`  note: ${n}`);
  for (const x of f.review) out.push(`  review (${x.item}): ${at(x)}  ${x.what}`);
  const cost = costLine(f, rate, true);
  if (cost) out.push(`  cost: ${cost}`);
  if (f.cost?.typical && !f.cost.ceiling) out.push(`  ceiling not priced: ${f.cost.ceiling_why}`);
  if (f.cost?.retries_note) out.push(`  ${f.cost.retries_note}`);
  out.push(`  fix: ${f.fix}`);
}

// One review item, never repeating a sentence: look-at lines that share a reason are listed together.
function item(out, it, byId) {
  out.push(`  ${it.id}  ${it.function} at ${at(it)}  (ref: ${it.ref})`);
  const said = new Set();
  const say = (text, pad) => {
    const fresh = text.split(/(?<=\.)\s+/).filter((x) => x && !said.has(x));
    fresh.forEach((x) => said.add(x));
    if (fresh.length) out.push(`${pad}${fresh.join(" ")}`);
  };
  say(it.what, "    ");
  const byWhat = new Map();
  for (const x of it.look_at) byWhat.set(x.what, [...(byWhat.get(x.what) ?? []), at(x)]);
  for (const [what, lines] of byWhat) {
    out.push(`    look at: ${lines.join(", ")}`);
    say(what, "      ");
  }
  out.push(`    findings: ${it.findings.map((id) => byId.get(id)).map((f) => `${f.id} ${f.rule} ${f.severity} ${at(f.location)}`).join(", ")}`);
  out.push("");
}

function arithmetic(out, figs) {
  if (!figs.length) return;
  out.push("ARITHMETIC");
  const seen = new Set();
  for (const { m, what } of figs.sort((x, y) => Number(x.m.id.slice(1)) - Number(y.m.id.slice(1)))) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(`  ${m.id}  ${what}: ${range(m)}`);
    for (const w of m.working) out.push(`      ${w}`);
  }
  out.push("");
}
const findingFigs = (f) => ["typical", "ceiling", "per_1000", "per_hour"].filter((k) => f.cost?.[k]).map((k) => ({ m: f.cost[k], what: `${f.id} ${f.rule} at ${at(f.location)}, ${k === "per_1000" ? "per 1,000" : k.replace("_", " ")}` }));

function assumptions(out, r) {
  const c = r.cost;
  const a = c.assumptions;
  out.push("ASSUMPTIONS");
  out.push(`  Prices: ${c.prices.file}, collected ${c.prices.collected}. Priced at the prices in effect on ${c.date}.`);
  for (const p of c.prices.used) {
    const tiers = p.tiers.map((t, i) => `$${t.input} input, $${t.output} output${p.tiers.length > 1 ? ` (prompts ${t.max_prompt_tokens === null ? `over ${p.tiers[i - 1].max_prompt_tokens.toLocaleString("en-US")}` : `up to ${t.max_prompt_tokens.toLocaleString("en-US")}`} tokens)` : ""}`).join("; ");
    out.push(`    ${p.model}: ${tiers} per 1M tokens, in effect ${p.effective_from}${p.effective_to ? ` to ${p.effective_to}` : " onward"}. ${p.source}`);
  }
  out.push(`  Typical user: ${a.typical_per_day} requests per day. Heavy user: ${a.heavy_per_day} requests per day. ${a.days_per_month} days a month.`);
  out.push(`  Input: ${a.input_tokens.toLocaleString("en-US")} tokens per request. Typical output: ${a.typical_output_tokens.toLocaleString("en-US")} tokens, or the cap in code when that is lower.`);
  out.push("  Ceiling of one request: the output cap in code, or the model's maximum when there is none. It is never multiplied by a request rate.");
  out.push(`  Stated rate for paths with no upper limit: ${a.calls_per_second} request${a.calls_per_second === 1 ? "" : "s"} per second, priced at typical cost.`);
  out.push("  Monthly and hourly figures use the dearest route. Each route is priced at the sum of the paid calls on its path, though a request may not run them all.");
  out.push(`  ${a.note}${a.from_config ? " Some were read from .bankrupt.json." : ""}`);
  out.push(`  ${a.retries}`);
  out.push(`  ${a.unknown_model}${a.model ? ` Set in .bankrupt.json: ${a.model}.` : ""}`);
  out.push(`  Plans: ${c.plans.length ? "read from .bankrupt.json." : "none configured; add \"plans\" to .bankrupt.json to compare cost with what users pay."}`);
  out.push(`  ${c.statement}`);
  out.push("");
}

function explainAll(r) {
  const out = [];
  const c = r.cost;
  const rate = c.assumptions.calls_per_second;
  const { serious, tighten, review } = ordered(r);
  top(r, out, true);
  headline(r, out, true);
  if (c.headline?.routes.length) {
    out.push("ROUTES (confirmed; each priced at the sum of the paid calls on its path, typical cost per request; a request may not run them all)");
    for (const x of c.headline.routes) out.push(`  ${routeName(x)}: ${x.typical ? fig(x.typical) : "not priced"}  (${x.findings.join(", ")})`);
    out.push("");
  }
  for (const [title, list] of [["CONFIRMED FINDINGS", serious], ["WORTH TIGHTENING", tighten], ["NEEDS REVIEW FINDINGS", review]]) {
    if (!list.length) continue;
    out.push(`${title} (${list.length})`);
    out.push("");
    for (const f of list) {
      block(out, f, rate);
      out.push("");
    }
  }
  if (r.review_items.length) {
    out.push(`REVIEW ITEMS (${r.review_items.length})`);
    out.push("  The scanner could not rule out a guard it does not know, or could not trace the whole path.");
    out.push("  Each review item is one cause; resolving it resolves every finding listed under it.");
    out.push("");
    const byId = new Map(r.findings.map((f) => [f.id, f]));
    for (const it of r.review_items) item(out, it, byId);
  }
  acceptedList(r, out);
  if (c.if_confirmed) {
    out.push(`If every needs-review finding were confirmed, the headline would be${c.if_confirmed.route ? ` (dearest route: ${routeName(c.if_confirmed.route)})` : ""}:`);
    headlineLines(out, c.if_confirmed, c, "  ", true);
    out.push("");
  }
  if (!r.stats.paid_calls) {
    out.push("No paid calls found. Looked for:");
    for (const x of r.looked_for) out.push(`  ${x.name} (${x.package}): ${x.calls.join(", ")}`);
    out.push("");
  }
  assumptions(out, r);
  const cv = r.coverage;
  const sk = cv.skipped_files;
  out.push("COVERAGE");
  out.push(`  paid calls: ${cv.paid_calls}, linked to an entry point: ${cv.linked}${cv.linked_by_review ? ` (${cv.linked_by_review} by review)` : ""}, not linked: ${cv.unlinked}${cv.not_reachable ? `, not reachable by users (review): ${cv.not_reachable}` : ""}`);
  out.push(`  files scanned: ${cv.files_scanned}${cv.files_outside_root ? ` (${cv.files_outside_root} outside the scan root, imported by the project)` : ""}, skipped: ${cv.files_skipped} (${sk.unsupported} unsupported language, ${sk.ignored} test or script files, ${sk.too_large} too large, ${sk.over_limit} over the file limit)`);
  for (const x of cv.not_read_code ?? []) {
    out.push(`  not read: ${x.name} (${x.kind === "workspace-package" ? "workspace package, no source found" : "import that does not resolve"}; imported at ${at(x.imported_at)})${x.paid_sdk?.length ? `; lists ${x.paid_sdk.join(", ")}` : ""}`);
  }
  if (cv.note) out.push(`  ${cv.note}`);
  out.push("");
  if (r.skipped.length) {
    out.push("SKIPPED");
    for (const x of r.skipped) {
      const where = x.file ? ` ${x.file}${x.line ? `:${x.line}` : ""}` : x.package ? ` ${x.package}` : "";
      out.push(`  ${x.kind}${where}: ${x.detail}`);
      if (x.affects?.length) out.push(`    affects: ${x.affects.map(at).join(", ")}`);
    }
    out.push("");
  }
  const figs = r.findings.flatMap(findingFigs);
  for (const [hh, who] of [[c.headline, "headline"], [c.if_confirmed, "if every needs-review finding were confirmed"]]) {
    if (!hh) continue;
    if (hh.typical) figs.push({ m: hh.typical, what: `${who}, typical use per month` });
    if (hh.heavy) figs.push({ m: hh.heavy, what: `${who}, heavy use per month` });
    for (const [k, what] of [["per_1000", "worst case per 1,000"], ["per_hour", "worst case per hour"], ["ceiling", "worst case, one request"], ["money", "worst case per month"]]) if (hh.worst[k]) figs.push({ m: hh.worst[k], what: `${who}, ${what}` });
    if (hh.worst_request?.money) figs.push({ m: hh.worst_request.money, what: `${who}, worst single request` });
  }
  arithmetic(out, figs);
  return `${out.join("\n")}\n`;
}

function explainOne(r, which) {
  const key = String(which).toUpperCase();
  if (/^R\d+$/.test(key)) {
    const it = r.review_items.find((x) => x.id === key);
    if (!it) throw new Error(`no review item ${which} in this report (review items: ${r.review_items.map((x) => x.id).join(", ") || "none"})`);
    const out = [];
    item(out, it, new Map(r.findings.map((f) => [f.id, f])));
    return `${out.join("\n")}`;
  }
  const list = /^BK\d{3}$/.test(key) ? r.findings.filter((f) => f.rule === key) : r.findings.filter((f) => f.id === (/^\d+$/.test(key) ? `F${key}` : key));
  if (!list.length) throw new Error(`no finding ${which} in this report (findings: ${r.findings.map((f) => f.id).sort((a, b) => a.slice(1) - b.slice(1)).join(", ") || "none"})`);
  const out = [];
  const rate = r.cost.assumptions.calls_per_second;
  const byId = new Map(r.findings.map((f) => [f.id, f]));
  for (const f of list.sort((a, b) => num(a) - num(b))) {
    block(out, f, rate);
    out.push("");
    const items = [...new Set(f.review.map((x) => x.item))].map((id) => r.review_items.find((x) => x.id === id)).filter(Boolean);
    if (items.length) {
      out.push("  Review items behind this finding:");
      for (const it of items) item(out, it, byId);
    }
    arithmetic(out, findingFigs(f));
  }
  const a = r.cost.assumptions;
  out.push(`Assumptions: ${a.input_tokens.toLocaleString("en-US")} input and ${a.typical_output_tokens.toLocaleString("en-US")} typical output tokens a request; ${a.calls_per_second} request${a.calls_per_second === 1 ? "" : "s"} a second where nothing limits it; prices from ${r.cost.prices.file}, in effect on ${r.cost.date}. --explain shows them all.`);
  out.push(r.cost.statement);
  return `${out.join("\n")}\n`;
}
