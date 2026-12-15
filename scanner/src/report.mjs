// Text, HTML and JSON reports (S14). All are built from the same report object.
// The default text is at most 80 columns wide: a summary box (verdict, what one user could cost,
// the three findings to fix first), what was checked, findings with a plain title, one cost line
// and the fix, review items (one line each), assumptions, the estimate statement and how to see
// more. toHTML(r) is the same content as one page. toText(r, { explain: "all" }) adds the full arithmetic, every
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

// The parts of the verdict: the counts, what is still open (INCOMPLETE only) and whether it is scoped to what was checked.
function verdictParts(r) {
  const s = r.stats;
  const cv = r.coverage;
  const bySeverity = Object.entries(s.severity).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ");
  const counts = `${plural(s.confirmed, "confirmed finding")}${bySeverity ? `: ${bySeverity}` : ""}`;
  const noRoute = cv.reachable_no_route ? `${plural(cv.reachable_no_route, "paid call")} decided reachable with no route named` : null;
  const mostUnlinked = cv.incomplete && (cv.unlinked + (cv.reachable_no_route ?? 0)) * 2 > cv.paid_calls - cv.not_reachable - cv.in_browser;
  const unreadPaid = (cv.not_read_code ?? []).filter((x) => x.paid_sdk?.length).length;
  const unread = unreadPaid ? `${plural(unreadPaid, "local package")} that use${unreadPaid === 1 ? "s" : ""} a paid SDK not read` : null;
  const unlinked = [mostUnlinked ? `${cv.unlinked} of ${cv.paid_calls} paid calls not linked to an entry point` : null, noRoute, unread].filter(Boolean).join("; ") || null;
  const incomplete = r.cost.verdict === "INCOMPLETE";
  return {
    counts,
    unlinked,
    review: s.needs_review ? `${s.needs_review} more need${s.needs_review === 1 ? "s" : ""} review` : "none needs review",
    open: incomplete ? [cv.files_scanned ? null : "no JavaScript or TypeScript files to scan", s.needs_review ? `${plural(s.needs_review, "finding")} need${s.needs_review === 1 ? "s" : ""} review` : null, unlinked].filter(Boolean) : null,
    scoped: !incomplete && /^NO CONFIRMED/.test(r.cost.verdict),
  };
}

// What the scan covered and left out, with the verdict line (when given) where --explain shows it.
function scopeLines(r, all, verdictLine) {
  const s = r.stats;
  const c = r.cost;
  const out = [all ? `${s.files} files, ${s.entries} entries, ${s.paid_calls} paid calls, ${s.loops} loops` +
    (r.packages.installed ? "" : ` (packages not installed: ${r.packages.missing.join(", ")})`)
    : `Scanned ${plural(s.files, "file")}: ${plural(s.entries, "route")}, ${plural(s.paid_calls, "AI call")}, ${plural(s.loops, "loop")}`];
  if (r.coverage.incomplete) out.push(`SCAN INCOMPLETE: ${r.coverage.note}`);
  if (verdictLine) out.push(verdictLine);
  if (verdictParts(r).scoped) checkedLines(r.coverage, out);
  if (r.packages.note) out.push(`NOTE: ${r.packages.note}`);
  for (const n of r.notes) out.push(`NOTE: ${n}`);
  if (c.prices.stale) out.push(`NOTE: ${c.prices.stale}`);
  const left = notChecked(r);
  if (left) out.push(`NOT CHECKED: ${left}; --explain lists ${/;/.test(left) ? "them" : "it"}.`);
  return out;
}

function top(r, out, all = false) {
  const v = verdictParts(r);
  out.push(`BANKRUPTCY REPORT   ${r.project}   ${r.cost.date}`);
  out.push(...scopeLines(r, all, v.open
    ? `Verdict: INCOMPLETE: ${v.open.join("; ")}   (${v.counts})`
    : `Verdict: ${r.cost.verdict}${v.scoped ? " in what was checked" : ""}   (${v.counts}; ${v.review}${v.unlinked ? `; ${v.unlinked}` : ""})`));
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
  const [one, many] = UNITS[c.unit] ?? ["a request", "request"];
  const model = c.model ? (c.model.id ?? modelLabel(c.model)) : null;
  const capped = c.ceiling && c.ceiling.low === c.typical.low && c.ceiling.high === c.typical.high;
  const ceiling = !c.ceiling ? (many !== "request" ? `, no upper limit on ${many}s` : "") : capped ? (ids ? `, which is also its ceiling [${c.ceiling.id}]` : ", which is also its ceiling") : `, up to ${m(c.ceiling)} for one request`;
  const parts = [`${model ? `${model}: ` : ""}${m(c.typical)} ${one}${ceiling}`];
  if (c.per_1000) parts.push(`${m(c.per_1000)} per 1,000 ${many}s, ${m(c.per_hour)} an hour at ${rate} ${many}${rate === 1 ? "" : "s"} a second`);
  return parts.join("; ");
}

// The unit of the worst case: what the stated rate counts.
const worstUnit = (w) => (w.per_1000?.working.some((x) => x.includes("loop turn")) ? "turn" : w.per_1000?.working.some((x) => x.includes("1,000 attempts")) ? "attempt" : "request");

function headlineLines(out, h, c, pad, ids) {
  const m = (x) => (ids ? fig(x) : range(x));
  const a = c.assumptions;
  out.push(`${pad}typical use   ${h.typical ? `${m(h.typical)} per month   (${a.typical_per_day} requests a day)` : "not priced"}`);
  out.push(`${pad}heavy use     ${h.heavy ? `${m(h.heavy)} per month   (${a.heavy_per_day} requests a day)` : "not priced"}`);
  const w = h.worst;
  if (w.unbounded) {
    const unit = [`${worstUnit(w)}s`, worstUnit(w)];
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

// ---------- default: one view of the report, shown as 80-column text or as an HTML page ----------

const WIDTH = 80;
// Each leak type in words for someone who does not write code; the rule's own title is in --explain.
const PLAIN = {
  BK001: "Anyone can use your AI without signing in",
  BK002: "One user can use your AI as much as they like",
  BK003: "A loop can keep calling your AI with no end",
  BK004: "A failed AI call is retried with no limit",
  BK005: "Your AI's answers have no length limit",
  BK009: "Your AI key is visible in the browser",
};
export const plainTitle = (f) => PLAIN[f.rule] ?? f.title;

// Terminal columns: wide East Asian characters and emoji take two, combining and format marks none.
// shortcut: the main wide ranges of Unicode's East Asian Width table, not all of it; use the full table if a script misaligns.
const WIDE = /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3FFFD}\p{Emoji_Presentation}]/u;
const ZERO = /[\p{Mn}\p{Me}\p{Cf}]/u;
export function cols(s) {
  let n = 0;
  for (const ch of s) n += ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
  return n;
}

// A line as lines of at most `width` columns, broken at spaces; a word wider than a line is cut.
// Continuation lines start with `pad`: by default under the text after a short label ("Fix: "), else two spaces in.
export function wrap(line, width = WIDTH, pad) {
  const text = line.replace(/\p{Cc}/gu, "?"); // a tab or newline in a file name would break the layout
  if (cols(text) <= width) return [text];
  const lead = text.match(/^ */)[0];
  pad ??= " ".repeat(lead.length + (text.slice(lead.length).match(/^[A-Za-z][A-Za-z ]{0,15}: /)?.[0].length ?? 2));
  const lines = [];
  let cur = lead;
  for (const tok of text.slice(lead.length).match(/\S+ */g)) {
    let word = tok.trimEnd();
    if (cur.trim() && cols(cur + word) > width) {
      lines.push(cur.trimEnd());
      cur = pad;
    }
    while (cols(cur + word) > width) {
      let head = "";
      for (const ch of word) {
        if (head && cols(cur + head + ch) > width) break;
        head += ch;
      }
      lines.push(cur + head);
      cur = pad;
      word = word.slice(head.length);
    }
    cur += word + tok.slice(tok.trimEnd().length);
  }
  lines.push(cur.trimEnd());
  return lines;
}

const UNITS = { "loop turn": ["a turn", "turn"], attempt: ["an attempt", "attempt"] };
const perSecond = (rate, unit) => `${rate} ${unit}${rate === 1 ? "" : "s"} a second`;

// Dollars in the box and the finding lines: to the cent from $0.01, below that to two significant figures.
// The exact figures are in --explain and --json.
export const money = (x) => (x === 0 ? "$0" : x >= 0.01 ? `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `$${x.toFixed(1 - Math.floor(Math.log10(x))).replace(/0+$/, "")}`); // below a cent: two significant figures, trailing zeros dropped
const shown = (m) => (money(m.low) === money(m.high) ? money(m.low) : `${money(m.low)} - ${money(m.high)}`);
// Why a finding is not priced, written out: the reader of the page cannot run --explain.
const whyNot = (f) => (f.rule === "BK009" ? "anyone who copies the key can use your account" : f.cost.why_not);

// One finding's cost in one short line. The model, the figure per 1,000 and the ids are in --explain.
function shortCost(f, rate) {
  const c = f.cost;
  if (!c) return null;
  if (!c.typical) return f.rule === "BK009" ? `no upper limit, because ${whyNot(f)}` : `not priced (${whyNot(f)})`;
  const [one, many] = UNITS[c.unit] ?? ["a request", "request"];
  if (c.per_hour) return `no upper limit (about ${shown(c.per_hour)} an hour at ${perSecond(rate, many)})`;
  if (!c.ceiling) return `${shown(c.typical)} ${one}${many !== "request" ? `, no upper limit on ${many}s` : ""}`;
  const capped = c.ceiling.low === c.typical.low && c.ceiling.high === c.typical.high;
  return `${shown(c.typical)} ${one}${capped ? "" : `, up to ${shown(c.ceiling)} for one request`}`;
}

// "Fix first": a key in the browser before anything else, then by severity, then by the cost an hour of an unlimited path.
const perHour = (f) => f.cost?.per_hour?.high ?? -1;
const fixOrder = (x, y) => (y[0].rule === "BK009") - (x[0].rule === "BK009") || rank.indexOf(x[0].severity) - rank.indexOf(y[0].severity) || perHour(y[0]) - perHour(x[0]) || num(x[0]) - num(y[0]);

// The confirmed findings the headline could not price, by reason, in words.
function unpricedNote(r, unpriced) {
  if (!unpriced.length) return null;
  const byWhy = new Map();
  for (const u of unpriced) {
    const why = whyNot(r.findings.find((f) => f.id === u.finding));
    byWhy.set(why, [...(byWhy.get(why) ?? []), u.finding]);
  }
  return [...byWhy].map(([why, ids]) => `Not priced: ${idList(ids)}, because ${why}.`).join(" ");
}

// Everything the default report says, once, for both the text and the HTML page (page: no command to run).
function view(r, page = false) {
  const c = r.cost;
  const s = r.stats;
  const h = c.headline;
  const a = c.assumptions;
  const rate = a.calls_per_second;
  const v = verdictParts(r);
  const { serious, tighten, review } = ordered(r);
  const routeOf = (x) => x.entry?.route ?? at(x.location);

  const status = v.open
    ? [`The scan could not check enough to give a verdict. Still open: ${v.open.join("; ")}.`, `So far: ${v.counts}. Until what is open is settled, this report does not say the app is safe.`]
    : [`${v.counts}; ${v.review}${v.unlinked ? `; ${v.unlinked}` : ""}.`];
  if (v.scoped) status.push("This does not mean the app is safe: the scanner finds only some leaks, and only in the code it could read. What it did not check is listed below.");

  const who = c.plans.length === 1 ? `one user on your ${c.plans[0].name} plan ($${c.plans[0].price} a month)` : "one user";
  let cost;
  if (h) {
    const w = h.worst;
    const month = (m, n) => (m ? [shown(m), "a month", `${n} requests a day`] : ["not priced", null, null]);
    const elsewhere = w.route && w.route.finding !== h.route?.finding ? `, on ${routeOf(w.route)}` : "";
    const worst = !w.unbounded ? (w.money ? [shown(w.money), "a month", "at the per-user limits in your code"] : ["not priced", null, w.why])
      : ["no upper limit", null, w.per_1000 ? `about ${shown(w.per_hour)} an hour at ${perSecond(rate, worstUnit(w))}${elsewhere}` : w.why];
    cost = {
      heading: `What ${who} could cost you${h.route ? `, on the dearest route found (${routeOf(h.route)})` : ""}`,
      rows: [["Normal use", ...month(h.typical, a.typical_per_day)], ["Heavy use", ...month(h.heavy, a.heavy_per_day)], ["Worst case", ...worst]],
      note: unpricedNote(r, h.unpriced),
    };
  } else {
    cost = { heading: `What ${who} could cost you`, rows: [], note: s.paid_calls ? "No figures, because no leak is confirmed. That is not the same as no cost." : "Nothing to price, because no paid AI calls were found." };
  }

  const groups = entries([...serious, ...tighten], rate).sort(fixOrder);
  const fix = groups.slice(0, 3).map((fs) => ({ title: plainTitle(fs[0]), rule: fs[0].rule, ids: idList(fs.map((x) => x.id)) }));
  const fixNote = groups.length > 3 ? `and ${groups.length - 3} more below`
    : groups.length ? null
    : v.open ? (r.review_items.length ? `nothing confirmed yet. First settle the ${plural(r.review_items.length, "review item")} below.` : "nothing confirmed yet, because the scan is incomplete.")
    : s.paid_calls ? "nothing confirmed. A leak can still be in what was not checked." : "nothing, because no paid AI calls were found.";

  const sections = [];
  let room = MAX_FINDINGS; // entries, not findings: a group of identical findings takes one
  for (const [title, list, why] of [["CONFIRMED FINDINGS", serious, ""], ["WORTH TIGHTENING", tighten, ", which do not raise the verdict"]]) {
    if (!list.length) continue;
    const shown = entries(list, rate).slice(0, Math.max(room, 1));
    room -= shown.length;
    const rest = list.length - shown.flat().length;
    sections.push({
      heading: `${title} (${list.length}${why})`,
      more: rest ? `and ${rest} more${page ? ", in the scanner's full report" : " (--explain lists them all)"}` : null,
      items: shown.map((fs) => {
        const f = fs[0];
        return { ids: idList(fs.map((x) => x.id)), severity: f.severity, title: plainTitle(f), rule: f.rule, where: where(fs), route: f.entry ? `${f.entry.route}${byReview(f)}` : null, cost: shortCost(f, rate), note: ipNote(f), fix: f.fix };
      }),
    });
  }

  const before = [];
  if (c.plans.length) before.push({ heading: "PLANS (from .bankrupt.json)", lines: c.plans.map((p) => `${p.name}, $${p.price} a month: normal use ${PLAN[p.typical]}; heavy use ${PLAN[p.heavy]}; worst case ${PLAN[p.worst]}`) });
  if (!s.paid_calls) before.push({ heading: "No paid calls found. Looked for:", lines: r.looked_for.map((x) => `${x.name} (${x.package}): ${x.calls.join(", ")}`) });
  const after = [];
  if (review.length) {
    const more = r.review_items.length - MAX_ITEMS;
    after.push({ heading: `NEEDS REVIEW (${plural(review.length, "finding")}, in ${plural(r.review_items.length, "review item")})`, lines: r.review_items.slice(0, MAX_ITEMS).map((it) => `${it.id}  ${itemLine(it)}`), more: more > 0 ? `and ${more} more review items` : null });
  }
  if (r.accepted?.length) after.push({ heading: `ACCEPTED (${r.accepted.length}, from .bankrupt.json)`, lines: r.accepted.map(acceptedLine) });

  const assumptions = [
    `Assumptions: ${a.typical_per_day} requests a day for a typical user, ${a.heavy_per_day} for a heavy one; ${a.input_tokens.toLocaleString("en-US")} input and ${a.typical_output_tokens.toLocaleString("en-US")} output tokens a request (less where the code caps it); ${perSecond(a.calls_per_second, "request")} where nothing limits it.`,
    `  Prices from ${c.prices.file} (collected ${c.prices.collected}), in effect on ${c.date}. These are assumptions, not measurements: change them in .bankrupt.json "usage".`,
  ];
  const ranged = r.findings.filter((f) => f.cost?.model && !f.cost.model.id && f.cost.model.candidates.length > 1);
  if (ranged.length) {
    const n = ranged.length;
    assumptions.push(`  Model unknown for ${plural(n, "finding")}, so ${n === 1 ? "its price is a range" : "their prices are ranges"}: set "model" in .bankrupt.json to the model you use, for example "model": "${ranged[0].cost.model.candidates[0]}".`);
  }
  return {
    project: r.project, date: c.date, level: c.verdict, verdict: `${c.verdict}${v.scoped ? " in what was checked" : ""}`, status, cost, fix, fixNote,
    scope: scopeLines(r, false).map((l) => (page ? l.replace(/; --explain lists (them|it)\.$/, ".").replace("run npm install (or npm ci) and scan again", "install them and scan again") : l)), before, sections, after, assumptions,
    disclaimer: "All figures are estimates, not a bill. The scan is not a guarantee that the app is safe: it reports only what it can see in the code.",
    more: "More: --explain shows the arithmetic, every assumption, the review details and what was skipped; --explain F1 shows one finding; --json has everything; --html <file> writes this report as a web page.",
  };
}

// The summary box: exactly WIDTH columns wide, box-drawing characters only.
function summaryBox(v) {
  const inner = WIDTH - 4;
  const line = (l, r) => `${l}${"─".repeat(WIDTH - 2)}${r}`;
  const rows = [line("┌", "┐")];
  const add = (text, pad) => {
    for (const l of wrap(text, inner, pad)) rows.push(`│ ${l}${" ".repeat(inner - cols(l))} │`);
  };
  add(`BANKRUPTCY REPORT   ${v.project}   ${v.date}`);
  rows.push(line("├", "┤"));
  add(`Verdict: ${v.verdict}`);
  for (const x of v.status) add(x);
  add("");
  add(`${v.cost.heading}:`, "    ");
  for (const [label, value, unit, detail] of v.cost.rows) add(`  ${label.padEnd(12)}${value}${unit ? ` ${unit}` : ""}${detail ? ` (${detail})` : ""}`, " ".repeat(14));
  if (v.cost.note) add(`  ${v.cost.note}`);
  rows.push(line("├", "┤"));
  if (v.fix.length) {
    add("Fix first:");
    v.fix.forEach((x, i) => add(`  ${i + 1}. ${x.title} (${x.rule}, ${x.ids})`, "     "));
    if (v.fixNote) add(`  ${v.fixNote}`);
  } else add(`Fix first: ${v.fixNote}`);
  rows.push(line("└", "┘"));
  return rows;
}

function plain(r) {
  const v = view(r);
  const out = [...summaryBox(v), "", ...v.scope, ""];
  const list = (x) => out.push(x.heading, ...x.lines.map((l) => `  ${l}`), ...(x.more ? [`  ${x.more}`] : []), "");
  v.before.forEach(list);
  for (const sec of v.sections) {
    out.push(sec.heading);
    for (const f of sec.items) {
      out.push(`  ${f.ids}  ${f.severity.toUpperCase()}  ${f.title} (${f.rule})`, `      ${f.where}${f.route ? `  <- ${f.route}` : ""}`);
      if (f.cost) out.push(`      Cost: ${f.cost}`);
      if (f.note) out.push(`      ${f.note}`);
      out.push(`      Fix: ${f.fix}`);
    }
    if (sec.more) out.push(`  ${sec.more}`);
    out.push("");
  }
  v.after.forEach(list);
  out.push(...v.assumptions, v.disclaimer, v.more);
  return `${out.flatMap((l) => wrap(l)).join("\n")}\n`;
}

// ---------- --html: the default report as one self-contained page ----------

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const TONE = { "HIGH RISK": "critical", "MEDIUM RISK": "high", INCOMPLETE: "high", "LOW RISK": "medium" };
// No external file, font or script: the policy below also stops the page from loading any.
const CSS = `:root{--paper:#F5F7FA;--ink:#18202C;--muted:#5A6474;--rule:#D8DEE7;--crit:#B4231A;--high:#9A5B00;--calm:#2F5D8A;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--paper:#11151B;--ink:#E6EAF0;--muted:#97A1AF;--rule:#29303A;--crit:#FF7466;--high:#F0AE4A;--calm:#8DB8E6}}
.critical{--tone:var(--crit)}.high{--tone:var(--high)}.medium{--tone:var(--calm)}.low{--tone:var(--muted)}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 "Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:46rem;margin:0 auto;padding:2.5rem 1.5rem 3rem}
h1,.fig{font-family:Bahnschrift,"DIN Alternate","Roboto Condensed","Arial Narrow",sans-serif;font-stretch:condensed}
header{border-left:.5rem solid var(--tone);padding:.1rem 0 .1rem 1.25rem;margin:0 0 2.25rem}
header .meta{color:var(--muted);margin:0 0 .4rem}
h1{font-size:clamp(2.2rem,7vw,3.4rem);line-height:1.05;font-weight:700;color:var(--tone);margin:0 0 .8rem}
h1 span{display:block;font-size:.5em;margin-top:.2rem}
header p{margin:.3rem 0;max-width:40rem}
section{margin:0 0 2.25rem}
h2{font-size:1.05rem;font-weight:600;margin:0 0 .6rem}
dl{margin:0;border-top:1px solid var(--rule)}
dl div{display:grid;grid-template-columns:8.5rem 1fr;gap:1rem;align-items:baseline;padding:.55rem 0;border-bottom:1px solid var(--rule)}
dt{color:var(--muted)}dd{margin:0}
.fig{font-size:1.45rem;font-weight:600;margin-right:.6rem}
.worst .fig{font-size:2rem;color:var(--tone)}
.detail,.note,.code,.where{color:var(--muted)}
.note{margin:.6rem 0 0}
ol{margin:0;padding-left:1.6rem}ol li{font-size:1.1rem;padding:.15rem 0}
.code{font-size:.9rem;margin-left:.35rem;white-space:nowrap}
.scope p{margin:.25rem 0;color:var(--muted);overflow-wrap:anywhere}
article{border-top:1px solid var(--rule);padding:.9rem 0}
article h3{font-size:1.12rem;margin:0 0 .3rem;font-weight:600}
.sev{display:inline-block;font-size:.8rem;color:var(--tone);border:1px solid currentColor;border-radius:.25rem;padding:0 .45rem;margin-right:.55rem;vertical-align:.15em}
article p{margin:.2rem 0}.where{overflow-wrap:anywhere}
ul{margin:0;padding-left:1.2rem}li{overflow-wrap:anywhere}
footer{border-top:2px solid var(--ink);padding-top:1rem;color:var(--muted);font-size:.9rem}
footer p{margin:.35rem 0}.end{font-family:ui-monospace,Consolas,monospace;font-size:.8rem}`;

// text: the text report of the same run, whose last line (count and checksum) the page shows.
export function toHTML(r, text = toText(r)) {
  const v = view(r, true);
  const end = text.trimEnd().split("\n").pop();
  const p = (s, cls) => `<p${cls ? ` class="${cls}"` : ""}>${esc(s)}</p>`;
  const list = (x) => `<section><h2>${esc(x.heading)}</h2><ul>${x.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>${x.more ? p(x.more) : ""}</section>`;
  const finding = (f) => `<article class="${f.severity.toLowerCase()}"><h3><span class="sev">${esc(f.severity)}</span>${esc(f.title)}<span class="code">${esc(f.rule)}, ${esc(f.ids)}</span></h3>
<p class="where">${esc(f.where)}${f.route ? `, reached from ${esc(f.route)}` : ""}</p>${f.cost ? `<p>Cost: ${esc(f.cost)}</p>` : ""}${f.note ? p(f.note) : ""}<p>Fix: ${esc(f.fix)}</p></article>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Bankruptcy report: ${esc(v.project)}, ${esc(v.date)}</title>
<style>${CSS}</style>
</head>
<body>
<main class="${TONE[v.level] ?? "low"}">
<header>
<p class="meta">Bankruptcy report for ${esc(v.project)}, ${esc(v.date)}</p>
<h1>${esc(v.level)}${v.verdict === v.level ? "" : `<span>${esc(v.verdict.slice(v.level.length))}</span>`}</h1>
${v.status.map((x) => p(x)).join("\n")}
</header>
<section>
<h2>${esc(v.cost.heading)}</h2>
${v.cost.rows.length ? `<dl>${v.cost.rows.map(([k, val, unit, d], i) => `<div${i === 2 ? ' class="worst"' : ""}><dt>${esc(k)}</dt><dd><span class="fig">${esc(val)}</span>${esc([unit, d].filter(Boolean).join(", "))}</dd></div>`).join("")}</dl>` : ""}
${v.cost.note ? p(v.cost.note, "note") : ""}
</section>
<section>
<h2>Fix first</h2>
${v.fix.length ? `<ol>${v.fix.map((x) => `<li>${esc(x.title)}<span class="code">${esc(x.rule)}, ${esc(x.ids)}</span></li>`).join("")}</ol>` : ""}
${v.fixNote ? p(v.fix.length ? v.fixNote : `${v.fixNote[0].toUpperCase()}${v.fixNote.slice(1)}`, v.fix.length ? "note" : "") : ""}
</section>
<section class="scope">
${v.scope.map((x) => p(x.trim())).join("\n")}
</section>
${v.before.map(list).join("\n")}
${v.sections.map((sec) => `<section><h2>${esc(sec.heading)}</h2>\n${sec.items.map(finding).join("\n")}${sec.more ? p(sec.more) : ""}</section>`).join("\n")}
${v.after.map(list).join("\n")}
<footer>
${[...v.assumptions.map((x) => x.trim()), v.disclaimer].map((x) => p(x)).join("\n")}
${p(`From the text report, whose last line is: ${end}`, "end")}
${p("Made with Bankrupt · github.com/Udaykumar2374/bankrupt", "made")}
</footer>
</main>
</body>
</html>
`;
}


const itemLine = (it) => `${it.function} (${at(it)}): ${plural(it.findings.length, "finding")} ${it.routes ? `on ${plural(it.routes, "route")}` : "that no route reaches"}`;

// R7: findings accepted in .bankrupt.json, with their reasons.
const acceptedLine = (a) => `${a.rule} ${a.severity.toUpperCase()} ${at(a.location)}${a.entry ? `  <- ${a.entry.route}` : ""}: ${a.reason}`;
function acceptedList(r, out) {
  if (!r.accepted?.length) return;
  out.push(`ACCEPTED (${r.accepted.length}, from .bankrupt.json)`);
  for (const a of r.accepted) out.push(`  ${acceptedLine(a)}`);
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
