// Phase 4, step 0 and the scanner side of the skill: the verdict when review is open, the
// .bankrupt.json "model" before model ids in the code, a route priced at the sum of its paid
// calls, review items named after what to read, accepted findings (R7) and review decisions
// recorded in .bankrupt.json (R9), and --review, the compact list the agent reads.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { toText } from "../src/report.mjs";
import { binPath, scan, words, writeProject } from "./helpers.mjs";

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${msg ?? ""} ${a} != ${b}`);
const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.severity} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.file}` : ""}`).join("\n");
const lineOf = (text, name) => text.split("\n").findIndex((l) => l.includes(`// #${name}`)) + 1;

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "@ai-sdk/anthropic": "4.0.1", "better-auth": "1.6.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
// A home-made per-user check the rules do not know: a needs-review item named checkQuota.
const QUOTA = `export async function checkQuota(id: string): Promise<boolean> { return id.length > 0; }
`;
const base = { "package.json": PKG, "tsconfig.json": TSCONFIG, "lib/auth.ts": AUTH, "lib/quota.ts": QUOTA };
const SESSION = `const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });`;
const route = (imports, body) => `import { headers } from "next/headers";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { anthropic } from "@ai-sdk/anthropic";
import { auth } from "@/lib/auth";
import { checkQuota } from "@/lib/quota";
${imports}
export async function POST(req: Request) {
  ${SESSION}
  const body = await req.json();
  ${body}
}
`;
const run = (files, date = "2026-12-12") => scan(writeProject({ ...base, ...files }), { date });
const QUOTA_GATE = `if (!(await checkQuota(session.user.id))) return new Response("slow down", { status: 429 }); // #gate`;
const LUNA = `const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: body.prompt, maxOutputTokens: 300 }); // #luna`;
// Signed in, behind the unknown checkQuota: BK002 needs review.
const reviewOnly = { "app/api/quota/route.ts": route("", `${QUOTA_GATE}\n  ${LUNA}\n  return Response.json(text);`) };

// ---------- a. the verdict when the scan is incomplete or review is open ----------

describe("a. verdict: never 'no serious findings' while review items are open", () => {
  test("only needs-review findings: INCOMPLETE, with the count", () => {
    const r = run(reviewOnly);
    assert.equal(r.stats.confirmed, 0, brief(r));
    assert.ok(r.stats.needs_review >= 1, brief(r));
    assert.equal(r.cost.verdict, "INCOMPLETE");
    const text = toText(r);
    assert.match(words(text), new RegExp(`Verdict: INCOMPLETE The scan could not check enough to give a verdict\\. Still open: ${r.stats.needs_review} findings? needs? review`));
    assert.doesNotMatch(text, /NO CONFIRMED (SERIOUS )?LEAKS/);
  });

  test("Low confirmed findings plus open review: INCOMPLETE, not NO CONFIRMED SERIOUS LEAKS", () => {
    // gpt-6-luna with no cap behind the unknown check: BK005 Low confirmed, BK002 needs review.
    const r = run({ "app/api/quota/route.ts": route("", `${QUOTA_GATE}\n  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: body.prompt });\n  return Response.json(text);`) });
    assert.ok(r.findings.some((f) => f.tier === "confirmed" && f.severity === "Low"), brief(r));
    assert.equal(r.cost.verdict, "INCOMPLETE");
    assert.doesNotMatch(toText(r), /NO CONFIRMED SERIOUS LEAKS/);
  });

  test("most paid calls not linked: INCOMPLETE says the scan is incomplete", () => {
    const r = run({ "lib/orphan.ts": `import { generateText } from "ai";\nimport { openai } from "@ai-sdk/openai";\nexport const go = (p: string) => generateText({ model: openai("gpt-6-luna"), prompt: p, maxOutputTokens: 100 });\n` });
    assert.equal(r.coverage.incomplete, true);
    assert.equal(r.cost.verdict, "INCOMPLETE");
    assert.match(words(toText(r)), /Verdict: INCOMPLETE The scan could not check enough to give a verdict\. Still open: .*not linked/);
  });

  test("serious confirmed findings keep their verdict, and the line still says review is open", () => {
    const r = run({
      ...reviewOnly,
      "app/api/open/route.ts": `import { generateText } from "ai";\nimport { openai } from "@ai-sdk/openai";\nexport async function POST(req: Request) {\n  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: await req.text(), maxOutputTokens: 300 });\n  return Response.json(text);\n}\n`,
    });
    assert.equal(r.cost.verdict, "HIGH RISK");
    assert.match(words(toText(r)), /Verdict: HIGH RISK \d+ confirmed findings?: [^.]*; \d+ more needs? review/);
  });

  test("nothing open and only Low findings: NO CONFIRMED SERIOUS LEAKS in what was checked", () => {
    const r = run({ "app/api/q/route.ts": route(`import { Ratelimit } from "@upstash/ratelimit";\nconst rl = new Ratelimit({ limiter: Ratelimit.slidingWindow(10, "60 s") } as any);`, `const { success } = await rl.limit(session.user.id);\n  if (!success) return new Response("slow", { status: 429 });\n  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: body.prompt });\n  return Response.json(text);`) });
    assert.equal(r.stats.needs_review, 0, brief(r));
    assert.equal(r.cost.verdict, "NO CONFIRMED SERIOUS LEAKS", brief(r));
  });
});

// ---------- b. .bankrupt.json "model" before model ids in the code ----------

describe("b. model precedence", () => {
  test("a \"model\" in .bankrupt.json beats model ids named in the code", () => {
    const r = run({
      ".bankrupt.json": JSON.stringify({ model: "gpt-6.2-sol" }),
      "lib/models.ts": `export const MODELS = [{ id: "gpt-6-luna" }, { id: "gpt-6.1-terra" }];\n`,
      ".env.example": "OPENAI_MODEL=gpt-6.1-terra\n",
      "app/api/pick/route.ts": route("", `const { text } = await generateText({ model: openai(body.model), prompt: body.prompt });\n  return Response.json(text);`),
    });
    const f = r.findings.find((x) => x.rule === "BK002" && x.entry?.file === "app/api/pick/route.ts");
    assert.ok(f, brief(r));
    assert.equal(f.cost.model.from, "config");
    assert.deepEqual(f.cost.model.candidates, ["gpt-6.2-sol"]);
    near(f.cost.typical.low, 0.002 + 500 * 10 / 1e6);
  });

  test("a model named at the call still wins over the config", () => {
    const r = run({ ".bankrupt.json": JSON.stringify({ model: "gpt-6.2-sol" }), "app/api/pick/route.ts": route("", `${LUNA}\n  return Response.json(text);`) });
    const f = r.findings.find((x) => x.rule === "BK002");
    assert.equal(f.cost.model.id, "gpt-6-luna");
  });
});

// ---------- c. a route costs the sum of its paid calls ----------

describe("c. a route is priced at the sum of the paid calls on its path", () => {
  // gpt-6-luna capped at 300: $0.0001 + 300 x $0.5/1M = $0.00025 (typical = ceiling)
  // claude-sonnet-5-5 capped at 1,000: typical $0.002 + 500 x $10/1M = $0.007; ceiling $0.002 + $0.01 = $0.012
  const r = run({
    "app/api/two/route.ts": route("", `${LUNA}
  const { text: more } = await generateText({ model: anthropic("claude-sonnet-5-5"), prompt: text, maxOutputTokens: 1000 }); // #sonnet
  return Response.json(more);`),
  });
  const h = r.cost.headline;

  test("typical, heavy and the worst-case rates use the sum", () => {
    assert.ok(h, brief(r));
    near(h.routes[0].typical.low, 0.00025 + 0.007);
    near(h.typical.low, 150 * 0.00725);
    near(h.heavy.low, 3000 * 0.00725);
    near(h.worst.per_1000.low, 7.25);
    near(h.worst.per_hour.low, 3600 * 0.00725);
    near(h.worst.ceiling.low, 0.00025 + 0.012);
  });

  test("the working lists each paid call and the sum", () => {
    const w = h.routes[0].typical.working.join("\n");
    assert.match(w, /route\.ts:\d+.*\$0\.00025/);
    assert.match(w, /route\.ts:\d+.*\$0\.007/);
    assert.match(w, /sum.*\$0\.00725/);
  });

  test("--explain says routes are priced at the sum of their paid calls", () => {
    const text = toText(r, { explain: "all" });
    assert.match(text, /ROUTES \(confirmed; each priced at the sum of the paid calls on its path/);
    assert.doesNotMatch(text, /dearest paid call/);
  });
});

// ---------- e. review items are named after what to read ----------

describe("e. review item names", () => {
  test("a run-time output cap and a run-time base URL are named, never 'line'", () => {
    const r = run({
      "app/api/cap/route.ts": route(`import { createOpenAI } from "@ai-sdk/openai";
let LIMITS: Record<string, number> = { a: 100, b: 200 }; // a let: not constant, so a run-time cap
const custom = createOpenAI({ baseURL: process.env.CUSTOM_URL });`, `${QUOTA_GATE}
  const { text } = await generateText({ model: custom("gpt-6-luna"), prompt: body.prompt, maxOutputTokens: LIMITS[body.model] });
  return Response.json(text);`),
    });
    assert.ok(r.review_items.length >= 2, JSON.stringify(r.review_items, null, 1));
    for (const it of r.review_items) {
      assert.ok(it.function && it.function !== "line", JSON.stringify(it));
      assert.doesNotMatch(it.function, /^(catch|then|finally|&&|\|\||\?\?|\?:)$/);
    }
    assert.ok(r.review_items.some((it) => /LIMITS|maxOutputTokens/.test(it.function)), JSON.stringify(r.review_items.map((x) => x.function)));
    assert.ok(r.review_items.some((it) => /baseURL|CUSTOM_URL|custom/.test(it.function)), JSON.stringify(r.review_items.map((x) => x.function)));
    assert.doesNotMatch(toText(r), /\bline at /);
  });

  test("checkQuota(id).catch(...) is named checkQuota, in the item and in its look-at line", () => {
    const r = run({ "app/api/c/route.ts": route("", `const ok = await checkQuota(session.user.id).catch(() => false); // #gate
  if (!ok) return new Response("slow down", { status: 429 });
  ${LUNA}
  return Response.json(text);`) });
    const it = r.review_items.find((x) => x.function === "checkQuota");
    assert.ok(it, JSON.stringify(r.review_items, null, 1));
    assert.match(it.look_at[0].what, /^checkQuota\(\)/);
    assert.doesNotMatch(JSON.stringify(r.review_items), /catch\(\) runs/);
  });

  test("every item has a ref: the function to declare, or the line", () => {
    const r = run(reviewOnly);
    const it = r.review_items.find((x) => x.function === "checkQuota");
    assert.equal(it.ref, "lib/quota.ts#checkQuota");
  });
});

// ---------- R7: accepted findings ----------

describe("R7: accepted findings in .bankrupt.json", () => {
  const open = `import { generateText } from "ai";\nimport { openai } from "@ai-sdk/openai";\nexport async function POST(req: Request) {\n  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: await req.text(), maxOutputTokens: 300 }); // #call\n  return Response.json(text);\n}\n`;
  const line = lineOf(open, "call");
  const r = run({
    "app/api/open/route.ts": open,
    ".bankrupt.json": JSON.stringify({ accepted: [
      { rule: "BK001", at: `app/api/open/route.ts:${line}`, reason: "demo route, behind a WAF limit" },
      { rule: "BK002", at: "app/api/gone/route.ts:3", reason: "stale" },
      { rule: "BK002", at: `app/api/open/route.ts:${line}`, reason: "the WAF limits each IP" },
    ] }),
  });

  test("an accepted finding leaves the findings, the counts and the headline, and is listed with its reason", () => {
    assert.deepEqual(r.findings.map((f) => f.rule), [], brief(r));
    assert.equal(r.accepted.length, 2);
    assert.equal(r.accepted[0].rule, "BK001");
    assert.equal(r.accepted[0].reason, "demo route, behind a WAF limit");
    assert.equal(r.stats.accepted, 2);
    assert.equal(r.cost.headline, null);
    assert.match(toText(r), /\nACCEPTED \(2, from \.bankrupt\.json\)\n {2}BK001 /);
    assert.match(words(toText(r)), /ACCEPTED \(2, from \.bankrupt\.json\) BK001 .*app\/api\/open\/route\.ts:\d+.*demo route, behind a WAF limit/);
  });

  test("accepting BK001 alone leaves the missing per-user limit (audit S3)", () => {
    const one = run({ "app/api/open/route.ts": open, ".bankrupt.json": JSON.stringify({ accepted: [{ rule: "BK001", at: `app/api/open/route.ts:${line}`, reason: "public demo" }] }) });
    assert.deepEqual(one.findings.map((f) => f.rule), ["BK002"], brief(one));
  });

  test("an entry that matches no finding is reported", () => {
    assert.ok(r.skipped.some((s) => s.kind === "config-error" && /accepted\[1\].*matches no finding/.test(s.detail)), JSON.stringify(r.skipped));
  });

  test("a bad entry is a config error", () => {
    const bad = run({ "app/api/open/route.ts": open, ".bankrupt.json": JSON.stringify({ accepted: [{ rule: "BK001" }] }) });
    assert.ok(bad.skipped.some((s) => s.kind === "config-error" && /accepted\[0\]/.test(s.detail)));
    assert.equal(bad.findings.length, 1);
  });
});

// ---------- R9: review decisions recorded in .bankrupt.json ----------

describe("R9: a review item marked 'not a guard' in .bankrupt.json", () => {
  test("its lines leave every finding behind it; a finding with no other line becomes confirmed", () => {
    const before = run(reviewOnly);
    const f0 = before.findings.find((f) => f.rule === "BK002");
    assert.equal(f0.tier, "needs-review", brief(before));
    const after = run({ ...reviewOnly, ".bankrupt.json": JSON.stringify({ not_guards: [{ ref: "lib/quota.ts#checkQuota", reason: "it only checks the id is not empty" }] }) });
    const f = after.findings.find((x) => x.rule === "BK002");
    assert.equal(f.tier, "confirmed", brief(after));
    assert.equal(f.review.length, 0);
    assert.ok(f.notes.some((n) => /checkQuota.*not a guard.*it only checks the id is not empty/.test(n)), JSON.stringify(f.notes));
    assert.equal(after.review_items.length, 0);
    assert.equal(after.cost.verdict, "HIGH RISK");
  });

  test("a line ref works too, and a ref that matches no item is reported", () => {
    const r0 = run(reviewOnly);
    const gate = lineOf(reviewOnly["app/api/quota/route.ts"], "gate");
    assert.equal(r0.review_items[0].look_at[0].line, gate);
    const r = run({ ...reviewOnly, ".bankrupt.json": JSON.stringify({ not_guards: [{ ref: `app/api/quota/route.ts:${gate}`, reason: "x" }, { ref: "lib/none.ts#nope", reason: "y" }] }) });
    assert.equal(r.findings.find((x) => x.rule === "BK002").tier, "confirmed", brief(r));
    assert.ok(r.skipped.some((s) => s.kind === "config-error" && /not_guards\[1\].*matches no review item/.test(s.detail)), JSON.stringify(r.skipped));
  });

  test("declaring the item as a guard instead resolves it the other way", () => {
    const r = run({ ...reviewOnly, ".bankrupt.json": JSON.stringify({ guards: [{ function: "lib/quota.ts#checkQuota", type: "rate" }] }) });
    assert.deepEqual(r.findings.filter((f) => f.rule === "BK002"), [], brief(r));
  });
});

// ---------- --review and --explain R1: what the agent reads ----------

describe("--review: one block per review item, for the agent", () => {
  const dir = writeProject({ ...base, ...reviewOnly });
  test("lists each item's id, name, ref, the lines to read and the findings behind it", () => {
    const p = spawnSync(process.execPath, [binPath, dir, "--review", "--date", "2026-12-12"], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /R1 {2}checkQuota\n/);
    assert.match(p.stdout, /ref: lib\/quota\.ts#checkQuota/);
    assert.match(p.stdout, /read: app\/api\/quota\/route\.ts:\d+/);
    assert.match(p.stdout, /findings: F\d+ BK002/);
    assert.ok(p.stdout.split("\n").length < 20, p.stdout);
  });
  test("--explain R1 shows one item", () => {
    const p = spawnSync(process.execPath, [binPath, dir, "--explain", "R1", "--date", "2026-12-12"], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /R1 {2}checkQuota/);
  });
  test("no review items: --review says so", () => {
    const clean = writeProject({ ...base, "app/api/x/route.ts": route("", `${LUNA}\n  return Response.json(text);`) });
    const p = spawnSync(process.execPath, [binPath, clean, "--review"], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /^No review items\./);
  });
});
