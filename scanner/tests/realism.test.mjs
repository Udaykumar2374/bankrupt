// Realism pass (after Phase 3): the model when the code does not name it (item 5), callbacks
// handed to an external package (item 7), and the report's shape (items 8 to 10).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { toText } from "../src/report.mjs";
import { binPath, scan, words, writeProject } from "./helpers.mjs";

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${msg ?? ""} ${a} != ${b}`);
const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.severity} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.file}` : ""}`).join("\n");
const one = (r, rule, file) => {
  const f = r.findings.filter((x) => x.rule === rule && (x.entry?.file ?? x.location.file) === file);
  assert.equal(f.length, 1, `${rule} ${file}\n${brief(r)}`);
  return f[0];
};
function lineOf(text, name) {
  const i = text.split("\n").findIndex((l) => l.includes(`// #${name}`));
  if (i < 0) throw new Error(`marker #${name} not found`);
  return i + 1;
}

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "@ai-sdk/anthropic": "4.0.1", "better-auth": "1.6.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const base = { "package.json": PKG, "tsconfig.json": TSCONFIG, "lib/auth.ts": AUTH };
// A signed-in route whose model comes from the request body: BK002, and BK005 (no cap).
const pick = (imports, model) => `import { headers } from "next/headers";
import { generateText } from "ai";
import { auth } from "@/lib/auth";
${imports}
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const body = await req.json();
  const { text } = await generateText({ model: ${model}, prompt: body.prompt });
  return Response.json(text);
}
`;
const OAI = `import { openai } from "@ai-sdk/openai";`;
const ANT = `import { anthropic } from "@ai-sdk/anthropic";`;
const HINT = / Model unknown for \d+ findings?, so (its price is a range|their prices are ranges): set "model" in \.bankrupt\.json to the model you use, for example "model": "[^"]+"\. /;
const run = (files) => scan(writeProject({ ...base, ...files }), { date: "2026-12-12" });

describe("unknown model: where the scanner looks, in order", () => {
  test("1. a model list in the code, for the call's provider, before env example files", () => {
    const r = run({
      "lib/models.ts": `export const MODELS = [{ id: "gpt-6-luna", name: "Luna" }, { id: "gpt-6.2-sol", name: "Sol" }, { id: "claude-opus-5-5", name: "Opus" }];\n`,
      ".env.example": "OPENAI_MODEL=gpt-6.1-terra\n",
      "app/api/pick/route.ts": pick(OAI, "openai(body.model)"),
    });
    const c = one(r, "BK002", "app/api/pick/route.ts").cost;
    assert.equal(c.model.from, "code");
    assert.deepEqual(c.model.candidates, ["gpt-6-luna", "gpt-6.2-sol"]); // Opus is not an OpenAI model
    near(c.typical.low, 0.0001 + 500 * 0.5 / 1e6); // gpt-6-luna at 500 tokens: $0.00035
    near(c.typical.high, 0.002 + 500 * 10 / 1e6); // gpt-6.2-sol: $0.007
    near(c.ceiling.high, 0.002 + 128000 * 10 / 1e6); // no cap: sol at its maximum, $1.282
    assert.match(c.typical.working.join("\n"), /model unknown/);
    assert.match(c.typical.working.join("\n"), /lib\/models\.ts/);
  });

  test("2. defaults in env example files", () => {
    const r = run({ ".env.example": "# chat\nOPENAI_MODEL=gpt-6.1-terra\n", "app/api/pick/route.ts": pick(OAI, "openai(process.env.OPENAI_MODEL!)") });
    const c = one(r, "BK002", "app/api/pick/route.ts").cost;
    assert.equal(c.model.from, "env-example");
    assert.deepEqual(c.model.candidates, ["gpt-6.1-terra"]);
    near(c.typical.low, 0.001 + 500 * 5 / 1e6); // $0.0035
    assert.match(c.typical.working.join("\n"), /\.env\.example:2/);
    assert.doesNotMatch(toText(r), HINT); // one candidate: a single price, nothing to narrow
  });

  test("3. gateway-style ids name the models even when none has a price", () => {
    const r = run({
      "lib/models.ts": `export const chatModels = [{ id: "xai/grok-9-fast" }, { id: "moonshotai/kimi-k9" }];\n`,
      "lib/pick.ts": "export function getModel(id: string): any { return id; }\n",
      "app/api/pick/route.ts": pick(`import { getModel } from "@/lib/pick";`, "getModel(body.model)"),
    });
    const c = one(r, "BK002", "app/api/pick/route.ts").cost;
    assert.equal(c.typical, null);
    assert.match(c.why_not, /moonshotai\/kimi-k9/);
    assert.match(c.why_not, /xai\/grok-9-fast/);
    assert.match(c.why_not, /not in prices\/2026-12\.json/);
  });

  test("4. a \"model\" setting in .bankrupt.json", () => {
    const r = run({ ".bankrupt.json": JSON.stringify({ model: "claude-sonnet-5-5" }), "app/api/pick/route.ts": pick(ANT, "anthropic(body.model)") });
    const c = one(r, "BK002", "app/api/pick/route.ts").cost;
    assert.equal(c.model.from, "config");
    near(c.typical.low, 0.002 + 500 * 10 / 1e6);
    assert.doesNotMatch(toText(r), /Model unknown for/);
  });

  test("5. otherwise a range over the provider's current models, labelled model unknown", () => {
    const r = run({ "app/api/pick/route.ts": pick(ANT, "anthropic(body.model)") });
    const c = one(r, "BK002", "app/api/pick/route.ts").cost;
    assert.equal(c.model.from, "provider-range");
    near(c.typical.low, 0.0001 + 500 * 0.5 / 1e6); // claude-haiku-5-5: $0.00035
    near(c.typical.high, 0.01 + 500 * 50 / 1e6); // claude-fable-5-1 and claude-fable-5, $10 / $50: $0.035
    assert.match(c.typical.working.join("\n"), /model unknown/);
    assert.match(toText(r, { explain: "all" }), /model unknown/);
    // One line says how to narrow the range, once, and names a model from the range.
    const text = words(toText(r));
    assert.match(text, HINT);
    assert.equal(text.match(/Model unknown for/g).length, 1);
    assert.ok(c.model.candidates.includes(text.match(HINT)[0].match(/"model": "([^"]+)"/)[1]));
  });

  test("not priced only when the provider is unknown too", () => {
    const r = run({
      "lib/pick.ts": "export function getModel(id: string): any { return id; }\n",
      "app/api/pick/route.ts": pick(`import { getModel } from "@/lib/pick";`, "getModel(body.model)"),
    });
    const c = one(r, "BK002", "app/api/pick/route.ts").cost;
    assert.equal(c.typical, null);
    assert.match(c.why_not, /provider/);
  });
});

describe("a callback handed to a method of an external package runs when that package calls it", () => {
  const BOT = `import { Chat } from "chat";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
const reply = (text: string) => generateText({ model: openai("gpt-6-luna"), prompt: text, maxOutputTokens: 300 });
async function onDirect(text: string) {
  return reply(text);
}
export function makeBot() {
  const bot = new Chat({ adapters: {} });
  bot.onNewMention(async (thread: any, message: any) => { // #inline
    await thread.post(await reply(message.text));
  });
  bot.onDirectMessage(onDirect); // #byref
  return bot;
}
`;
  const ROUTE = `import { makeBot } from "@/lib/bot";
export async function POST(req: Request) {
  const bot = makeBot();
  return bot.webhooks.slack(req);
}
`;
  const r = run({ "lib/bot.ts": BOT, "app/api/slack/route.ts": ROUTE });

  test("the paid call reached only through the callback is needs-review, with the registration as the line to read", () => {
    const fs = r.findings.filter((f) => f.rule === "BK001" && f.entry?.file === "app/api/slack/route.ts");
    assert.ok(fs.length >= 1, brief(r));
    for (const f of fs) {
      assert.equal(f.tier, "needs-review", brief(r));
      const lines = f.review.map((x) => `${x.file}:${x.line}`);
      assert.ok(lines.includes(`lib/bot.ts:${lineOf(BOT, "inline")}`) || lines.includes(`lib/bot.ts:${lineOf(BOT, "byref")}`), JSON.stringify(f.review));
    }
    const item = r.review_items.find((x) => /onNewMention|onDirectMessage/.test(x.function ?? ""));
    assert.ok(item, JSON.stringify(r.review_items, null, 1));
    assert.ok(item.look_at.some((x) => /package/.test(x.what)), JSON.stringify(item));
  });

  test("also when the package object reaches the registering function as a typed parameter (app I's shape)", () => {
    const x = run({
      "lib/bot.ts": `import { Chat } from "chat";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
const reply = (text: string) => generateText({ model: openai("gpt-6-luna"), prompt: text, maxOutputTokens: 300 });
function register({ bot }: { bot: Chat }) {
  bot.onNewMention(async (thread: any, message: any) => {
    await thread.post(await reply(message.text));
  });
}
function create() {
  const bot = new Chat({ adapters: {} });
  register({ bot });
  return bot;
}
function attach(bot: Chat) {
  bot.onDirectMessage(async (thread: any, message: any) => reply(message.text));
}
export function getBot() { const b = create(); attach(b); return b; }
`,
      "app/api/slack/route.ts": ROUTE.replace(/makeBot/g, "getBot"),
    });
    const fs = x.findings.filter((f) => f.rule === "BK001" && f.entry?.file === "app/api/slack/route.ts");
    assert.ok(fs.length >= 1, brief(x));
    for (const f of fs) assert.equal(f.tier, "needs-review", JSON.stringify(f.review));
  });

  test("a callback handed to a local function, or to an array method, still runs on the spot", () => {
    const x = run({
      "lib/run.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const later = (cb: () => Promise<unknown>) => cb();
export const ask = (p: string) => generateText({ model: openai("gpt-6-luna"), prompt: p, maxOutputTokens: 300 });
`,
      "app/api/local/route.ts": `import { later, ask } from "@/lib/run";
export async function POST(req: Request) {
  const t = await req.text();
  await later(async () => ask(t));
  await Promise.all([t].map(async (s) => ask(s)));
  return Response.json({ ok: true });
}
`,
    });
    const f = one(x, "BK001", "app/api/local/route.ts");
    assert.equal(f.tier, "confirmed", JSON.stringify(f.review));
  });
});

// One fixture for the report shape: confirmed, worth tightening, needs review, a package wrapper on three routes.
const PROJECT = {
  ...base,
  "lib/ratelimit.ts": `import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
export const ratelimit = new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(20, "1 m") });
`,
  "app/api/open/route.ts": `import { generateText } from "ai";
${ANT}
export async function POST(req: Request) {
  const { text } = await generateText({ model: anthropic("claude-opus-5-5"), prompt: await req.text(), maxOutputTokens: 128000 });
  return Response.json(text);
}
`,
  "app/api/limited/route.ts": `import { headers } from "next/headers";
import { generateText } from "ai";
${ANT}
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const { success } = await ratelimit.limit(session.user.id);
  if (!success) return new Response("slow down", { status: 429 });
  const { text } = await generateText({ model: anthropic("claude-sonnet-5-5"), prompt: await req.text() });
  return Response.json(text);
}
`,
};
for (const n of [1, 2, 3]) {
  PROJECT[`app/api/team${n}/route.ts`] = `import { generateText } from "ai";
${OAI}
import { withTeam } from "@acme/edge-auth";
export const POST = withTeam(async (req: Request) => Response.json(await generateText({ model: openai("gpt-6-luna"), prompt: await req.text(), maxOutputTokens: 300 })));
`;
}

describe("the default text report", () => {
  const r = run(PROJECT);
  const text = toText(r);
  const lines = text.trimEnd().split("\n");

  test("fits one 80-line screen, in order: verdict, headline, fix first, findings, worth tightening, review items, assumptions, disclaimer, how to see more", () => {
    assert.ok(lines.length <= 80, `${lines.length} lines\n${text}`);
    const order = ["BANKRUPTCY REPORT", "Verdict: HIGH RISK", "Normal use", "Heavy use", "Worst case", "Fix first:", "CONFIRMED FINDINGS", "WORTH TIGHTENING", "NEEDS REVIEW", "Assumptions:", "estimates", "--explain"];
    let at = -1;
    for (const s of order) {
      const i = text.indexOf(s);
      assert.ok(i > at, `${s} out of order\n${text}`);
      at = i;
    }
    assert.doesNotMatch(text, /ARITHMETIC|SKIPPED|look at:/);
  });

  test("the headline names the dearest confirmed route and prices the unlimited path three ways (two in --explain)", () => {
    assert.match(text, /\/api\/open/);
    assert.match(text, /about \$50\.40 an hour at 1 request a second/); // 3,600 x $0.014
    const all = toText(r, { explain: "all" });
    assert.match(all, /per 1,000 requests/);
    assert.match(all, /up to \$2\.564 \[C\d+\] for one request/);
  });

  test("findings are numbered in display order, one to five lines each (title, where, cost, note, fix), wrapped lines aside", () => {
    const heads = lines.map((l, i) => [l, i]).filter(([l]) => /^ {2}F\d+ /.test(l));
    assert.ok(heads.length >= 2, text);
    heads.forEach(([l], k) => assert.match(l, new RegExp(`^  F${k + 1} `), `display order: ${l}`));
    for (const [, i] of heads) {
      let n = 1;
      while (/^ {6}\S/.test(lines[i + n] ?? "")) n++;
      for (let k = i + n; /^ {7}/.test(lines[k] ?? ""); k++) if (/^ {6}\S/.test(lines[k + 1] ?? "")) n++; // wrapped lines go deeper
      assert.ok(n <= 5, `${lines[i]} takes ${n} lines`);
    }
    // ids in the JSON follow the same order: F1 is the first shown
    assert.equal(r.findings.find((f) => f.id === "F1").tier, "confirmed");
    assert.equal(r.findings.find((f) => f.id === "F1").severity, "Critical");
  });

  test("BK005 on a path with a per-user limit is under WORTH TIGHTENING", () => {
    const wt = text.slice(text.indexOf("WORTH TIGHTENING"), text.indexOf("NEEDS REVIEW"));
    assert.match(wt, /BK005/);
    assert.match(wt, /app\/api\/limited\/route\.ts/);
  });

  test("review items take one line each, with the count", () => {
    const sec = text.slice(text.indexOf("NEEDS REVIEW"), text.indexOf("Assumptions:"));
    assert.match(sec, /NEEDS REVIEW \(6 findings, in 1 review item\)/); // BK001 and BK002 on each team route
    assert.equal((sec.match(/^ {2}R\d+ /gm) ?? []).length, 1, sec);
    assert.match(sec, /R1 .*withTeam.*6 findings on 3 routes/);
  });

  test("assumptions in two lines, each wrapped under its own start", () => {
    const i = lines.findIndex((l) => l.startsWith("Assumptions:"));
    const j = lines.findIndex((l, k) => k > i && /^ {2}\S/.test(l));
    assert.ok(lines.slice(i + 1, j).every((l) => /^ {13}\S/.test(l)), lines.slice(i, j).join("\n"));
    assert.match(words(lines.slice(i, j).join("\n")), /5 requests a day.*100/);
    const end = lines.findIndex((l, k) => k > j && !/^ {4}\S/.test(l));
    const second = words(lines.slice(j, end).join("\n"));
    assert.match(second, /prices\/2026-12\.json/);
    assert.match(second, /\.bankrupt\.json/);
  });
});

describe("--explain", () => {
  const r = run(PROJECT);
  const all = toText(r, { explain: "all" });

  test("everything: full arithmetic, full assumptions, review details, coverage, skipped", () => {
    for (const s of ["ARITHMETIC", "ASSUMPTIONS", "look at:", "COVERAGE", "SKIPPED", "If every needs-review finding were confirmed"]) assert.ok(all.includes(s), s);
    const [body, arith] = all.split("\nARITHMETIC");
    const refs = new Set(body.match(/\[C\d+\]/g));
    assert.ok(refs.size > 5);
    for (const ref of refs) assert.match(arith, new RegExp(`^  ${ref.slice(1, -1)}\\b`, "m"), ref);
    for (const f of r.findings) assert.ok(all.includes(`${f.location.file}:${f.location.line}`) && all.includes(f.id));
    for (const s of r.skipped) assert.ok(all.includes(s.kind), s.kind);
  });

  test("one finding: its path, its figures with their working, and its review lines", () => {
    const f = r.findings.find((x) => x.rule === "BK001" && x.entry?.file === "app/api/open/route.ts");
    const t = toText(r, { explain: f.id });
    assert.match(t, new RegExp(`^${f.id} `, "m"));
    assert.match(t, /path: /);
    assert.match(t, /input: 1,000 tokens/);
    assert.match(t, /output: 500 tokens/);
    assert.match(t, /output: 128,000 tokens/);
    assert.doesNotMatch(t, /app\/api\/team1/);
    assert.throws(() => toText(r, { explain: "F99" }), /F99/);
  });

  test("a review item never repeats a sentence", () => {
    const item = all.slice(all.indexOf("  R1 "), all.indexOf("\n\n", all.indexOf("  R1 ")));
    const sentences = item.split(/(?<=\.)\s+|\n/).map((s) => s.replace(/^\s*(look at: \S+(, \S+)*\s*)?/, "").trim()).filter((s) => s.length > 20);
    const dupes = sentences.filter((s, i) => sentences.indexOf(s) !== i);
    assert.deepEqual(dupes, [], item);
  });

  test("the command line takes --explain and --explain <finding>", () => {
    const dir = writeProject(PROJECT);
    const def = execFileSync(process.execPath, [binPath, dir, "--date", "2026-12-12"]).toString();
    const ex = execFileSync(process.execPath, [binPath, dir, "--date", "2026-12-12", "--explain"]).toString();
    const one1 = execFileSync(process.execPath, [binPath, dir, "--date", "2026-12-12", "--explain", "F1"]).toString();
    assert.doesNotMatch(def, /ARITHMETIC/);
    assert.match(ex, /ARITHMETIC/);
    assert.match(one1, /^F1 /m);
    const bad = spawnSync(process.execPath, [binPath, dir, "--explain", "F99"]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr.toString(), /F99/);
  });
});
