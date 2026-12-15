// Cost model (M1 to M8), after the realism pass: typical cost and ceiling are separate, SDK
// retries are a note, unlimited paths are priced per 1,000 requests and per hour at typical
// cost, the headline names the dearest confirmed route, and BK005 is High only on a path
// with no per-user limit. Expected figures are worked out by hand from prices/2026-12.json.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scan, writeProject } from "./helpers.mjs";

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${msg ?? ""} ${a} != ${b}`);
const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.severity} ${f.tier} ${f.location.file}:${f.location.line}`).join("\n");
const one = (r, rule, file) => {
  const f = r.findings.filter((x) => x.rule === rule && x.entry?.file === file);
  assert.equal(f.length, 1, `${rule} ${file}\n${brief(r)}`);
  return f[0];
};

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "@ai-sdk/anthropic": "4.0.1", "@ai-sdk/google": "4.0.1", "better-auth": "1.6.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const base = { "package.json": PKG, "tsconfig.json": TSCONFIG, "lib/auth.ts": AUTH };
const signed = (imports, call) => `import { headers } from "next/headers";
import { generateText } from "ai";
import { auth } from "@/lib/auth";
${imports}
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const { text } = await generateText(${call});
  return Response.json(text);
}
`;
const open = (imports, call) => `import { generateText } from "ai";
${imports}
export async function POST(req: Request) {
  const { text } = await generateText(${call});
  return Response.json(text);
}
`;
const OAI = `import { openai } from "@ai-sdk/openai";`;
const ANT = `import { anthropic } from "@ai-sdk/anthropic";`;
const GOO = `import { google } from "@ai-sdk/google";`;

const ROUTES = {
  "app/api/chat/route.ts": signed(OAI, `{ model: openai("gpt-6-luna"), prompt: await req.text(), maxOutputTokens: 300 }`),
  "app/api/open/route.ts": open(ANT, `{ model: anthropic("claude-opus-5-5"), prompt: await req.text(), maxOutputTokens: 128000 }`),
  "app/api/nocap/route.ts": signed(OAI, `{ model: openai("gpt-6.2-sol"), prompt: await req.text(), maxRetries: 0 }`),
  "app/api/custom/route.ts": open(`import { createOpenAI } from "@ai-sdk/openai";
const proxy = createOpenAI({ baseURL: "https://proxy.example.com/v1" });`, `{ model: proxy("gpt-6-luna"), prompt: await req.text(), maxOutputTokens: 100 }`),
  "app/api/unknown/route.ts": signed(OAI, `{ model: openai("my-finetune"), prompt: await req.text(), maxOutputTokens: 100 }`),
  "app/api/runtime/route.ts": signed(OAI, `{ model: openai("gpt-6-luna"), prompt: await req.text(), maxOutputTokens: Number(process.env.MAX_OUT) }`),
  "app/api/flash/route.ts": signed(GOO, `{ model: google("gemini-3.8-flash"), prompt: await req.text(), maxOutputTokens: 1000 }`),
  "app/api/vendor/route.ts": `import { generateText } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import { withTeam } from "@acme/edge-auth";
export const POST = withTeam(async (req: Request) => {
  const { text } = await generateText({ model: anthropic("claude-fable-5-2"), prompt: await req.text(), maxOutputTokens: 1000 });
  return Response.json(text);
});
`,
};

describe("per-call cost: typical output and ceiling are separate", () => {
  const r = scan(writeProject({ ...base, ...ROUTES }), { date: "2026-12-12" });

  test("typical output is 500 tokens, capped by the code's cap when that is lower", () => {
    const c = one(r, "BK002", "app/api/chat/route.ts").cost;
    // gpt-6-luna $0.1 / $0.5: 1,000 x 0.1/1M + 300 x 0.5/1M (the cap of 300 is below 500)
    near(c.typical.low, 0.0001 + 0.00015);
    near(c.typical.high, 0.00025);
    near(c.ceiling.high, 0.00025); // the ceiling is at the same cap
    const w = c.typical.working.join("\n");
    assert.match(w, /300 tokens/);
    assert.match(w, /cap .*app\/api\/chat\/route\.ts:\d+/);
    assert.match(w, /assum/i);
    assert.match(c.typical.id, /^C\d+$/);
  });

  test("the cap or model maximum is used only for the ceiling", () => {
    const c = one(r, "BK005", "app/api/open/route.ts").cost;
    near(c.typical.low, 0.004 + 500 * 20 / 1e6); // opus $4 / $20, 500 typical output tokens: 0.014
    near(c.ceiling.low, 0.004 + 128000 * 20 / 1e6); // 2.564 at the cap
    near(c.ceiling.high, 2.564);
    assert.match(c.ceiling.working.join("\n"), /128,000 tokens/);
  });

  test("with no cap the ceiling uses the model maximum, and the working says so", () => {
    const c = one(r, "BK005", "app/api/nocap/route.ts").cost;
    near(c.typical.low, 0.002 + 0.005); // gpt-6.2-sol $2 / $10
    near(c.ceiling.low, 0.002 + 1.28);
    const w = c.ceiling.working.join("\n");
    assert.match(w, /no output cap/i);
    assert.match(w, /maximum/i);
  });

  test("SDK retries do not multiply the cost; they are a note", () => {
    for (const file of ["app/api/chat/route.ts", "app/api/open/route.ts"]) {
      const f = r.findings.find((x) => x.entry?.file === file && x.cost?.typical);
      assert.equal(f.cost.typical.low, f.cost.typical.high, `${file}: one known model, so one figure`);
      assert.match(f.cost.retries_note, /retr/i);
      assert.match(f.cost.retries_note, /not billed|not counted/i);
    }
    assert.match(one(r, "BK005", "app/api/nocap/route.ts").cost.retries_note, /maxRetries/);
  });

  test("unlimited paths: per 1,000 requests and per hour at typical cost, and the per-request ceiling", () => {
    const c = one(r, "BK001", "app/api/open/route.ts").cost;
    near(c.per_1000.high, 1000 * 0.014);
    near(c.per_hour.low, 3600 * 0.014); // 1 request a second, typical cost
    near(c.per_hour.high, 3600 * 0.014); // never the ceiling times a rate
    near(c.ceiling.high, 2.564);
    assert.match(c.per_hour.working.join("\n"), /1 request per second/);
  });

  test("a cap computed at run time: typical is priced at 500 tokens, the ceiling is not", () => {
    const c = one(r, "BK002", "app/api/runtime/route.ts").cost;
    near(c.typical.low, 0.0001 + 0.00025);
    assert.equal(c.ceiling, null);
    assert.match(c.ceiling_why, /run time/);
  });

  for (const [rule, file, why] of [
    ["BK001", "app/api/custom/route.ts", /proxy\.example\.com/],
    ["BK002", "app/api/unknown/route.ts", /my-finetune/],
  ]) {
    test(`${file}: no dollar figure, and the reason`, () => {
      const c = one(r, rule, file).cost;
      assert.equal(c.typical, null);
      assert.equal(c.per_hour, null);
      assert.match(c.why_not, why);
    });
  }

  test("the price in effect on the scan date is used", () => {
    near(one(r, "BK002", "app/api/flash/route.ts").cost.typical.low, 0.00075 + 500 * 3.75 / 1e6);
    const later = scan(writeProject({ ...base, "app/api/flash/route.ts": ROUTES["app/api/flash/route.ts"] }), { date: "2027-01-01" });
    near(one(later, "BK002", "app/api/flash/route.ts").cost.typical.low, 0.0015 + 500 * 7.5 / 1e6);
    assert.ok(later.cost.prices.used.some((p) => p.model === "gemini-3.8-flash" && p.effective_from === "2027-01-01"));
  });

  test("headline: the dearest confirmed route, named; no cheapest-to-dearest blend", () => {
    const h = r.cost.headline;
    assert.equal(r.cost.verdict, "HIGH RISK");
    assert.equal(h.route.entry.file, "app/api/open/route.ts");
    assert.match(h.route.entry.route, /\/api\/open/);
    near(h.typical.low, 5 * 30 * 0.014);
    near(h.typical.high, 5 * 30 * 0.014);
    near(h.heavy.high, 100 * 30 * 0.014);
    assert.equal(h.worst.unbounded, true);
    near(h.worst.per_1000.high, 14);
    near(h.worst.per_hour.high, 3600 * 0.014);
    near(h.worst.ceiling.high, 2.564);
    const priced = h.routes.filter((x) => x.typical);
    assert.ok(priced.length >= 4);
    for (let i = 1; i < priced.length; i++) assert.ok(priced[i - 1].typical.high >= priced[i].typical.high, "routes dearest first");
    assert.ok(h.routes.slice(priced.length).every((x) => !x.typical), "unpriced routes last");
    assert.deepEqual(h.unpriced.map((u) => u.file).sort(), ["app/api/custom/route.ts", "app/api/unknown/route.ts"], JSON.stringify(h.unpriced));
  });

  test("needs-review findings change only the separate 'if confirmed' headline", () => {
    assert.equal(one(r, "BK001", "app/api/vendor/route.ts").tier, "needs-review");
    // claude-fable-5-2 $8 / $40, cap 1,000 above 500 typical: 0.008 + 0.02 = 0.028 per request
    assert.equal(r.cost.if_confirmed.route.entry.file, "app/api/vendor/route.ts");
    near(r.cost.if_confirmed.typical.low, 150 * 0.028);
    near(r.cost.headline.typical.low, 150 * 0.014);
  });

  test("every dollar figure has an id and its arithmetic", () => {
    const money = [];
    const go = (x) => {
      if (Array.isArray(x)) x.forEach(go);
      else if (x && typeof x === "object") {
        if (typeof x.low === "number") money.push(x);
        else Object.values(x).forEach(go);
      }
    };
    go(r.cost);
    go(r.findings.map((f) => f.cost));
    assert.ok(money.length > 10);
    for (const m of money) {
      assert.match(m.id, /^C\d+$/);
      assert.ok(m.working.length >= 2, JSON.stringify(m));
    }
  });
});

describe("a loop: per turn at typical cost, no ceiling per request", () => {
  const r = scan(writeProject({
    ...base,
    "app/api/agent/route.ts": `import { headers } from "next/headers";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { auth } from "@/lib/auth";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  let done = false;
  const history: string[] = [];
  while (!done) {
    const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: history.join("\\n") || "go on", maxOutputTokens: 300 });
    history.push(text);
    done = text === "done";
  }
  return Response.json({ ok: true });
}
`,
    "app/api/relay/route.ts": `import { headers } from "next/headers";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { auth } from "@/lib/auth";
const ask = (p: string) => generateText({ model: openai("gpt-6-luna"), prompt: p, maxOutputTokens: 300 });
async function relay(p: string): Promise<string> {
  const { text } = await ask(p);
  return text === "done" ? text : relay(text);
}
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  return Response.json({ text: await relay(await req.text()) });
}
`,
  }), { date: "2026-12-12" });

  test("a loop whose paid call is reached through another function says so", () => {
    const c = one(r, "BK003", "app/api/relay/route.ts").cost;
    assert.equal(c.typical, null);
    assert.match(c.why_not, /reached through other functions/);
  });

  test("BK003 is priced per turn; the request has no upper limit", () => {
    const c = one(r, "BK003", "app/api/agent/route.ts").cost;
    near(c.typical.low, 0.00025);
    assert.equal(c.ceiling, null);
    assert.equal(c.unit, "loop turn");
    near(c.per_1000.low, 0.25);
    near(c.per_hour.low, 3600 * 0.00025);
    assert.equal(r.cost.headline.worst.ceiling, null);
    assert.equal(r.cost.headline.worst_request.unbounded, true);
  });
});

describe("assumptions, prompt-length tiers and plans from .bankrupt.json", () => {
  const r = scan(writeProject({
    ...base,
    ".bankrupt.json": JSON.stringify({ usage: { typical_per_day: 10, input_tokens: 150000, typical_output_tokens: 200 }, plans: [{ name: "Free", price: 0 }, { name: "Pro", price: 19 }] }),
    "app/api/haiku/route.ts": signed(ANT, `{ model: anthropic("claude-haiku-5-5"), prompt: await req.text(), maxOutputTokens: 1000 }`),
  }), { date: "2026-12-12" });

  test("a prompt over 100K tokens uses Haiku 5.5's long-prompt price; typical output comes from config", () => {
    const c = one(r, "BK002", "app/api/haiku/route.ts").cost;
    near(c.typical.low, 150000 * 0.5 / 1e6 + 200 * 2.5 / 1e6); // 0.0755
    near(c.ceiling.low, 0.075 + 1000 * 2.5 / 1e6); // 0.0775
    assert.match(c.typical.working.join("\n"), /100,000/);
  });

  test("usage assumptions come from .bankrupt.json and are labelled", () => {
    assert.equal(r.cost.assumptions.typical_per_day, 10);
    assert.equal(r.cost.assumptions.heavy_per_day, 100);
    assert.equal(r.cost.assumptions.typical_output_tokens, 200);
    assert.equal(r.cost.assumptions.from_config, true);
    near(r.cost.headline.typical.low, 10 * 30 * 0.0755);
  });

  test("each plan is compared with the cost", () => {
    const [free, pro] = r.cost.plans;
    assert.equal(free.name, "Free");
    assert.equal(pro.price, 19);
    assert.equal(pro.typical, "exceeds"); // 300 x $0.0755 = $22.65 > $19
    assert.equal(pro.worst, "no upper limit");
  });

  test("bad config is reported, not thrown", () => {
    const bad = scan(writeProject({ ...base, ".bankrupt.json": JSON.stringify({ usage: { typical_per_day: -1 }, plans: [{ name: "X" }], model: 7 }) }), { date: "2026-12-12" });
    assert.equal(bad.skipped.filter((s) => s.kind === "config-error").length, 3, JSON.stringify(bad.skipped));
    assert.equal(bad.cost.assumptions.typical_per_day, 5);
    assert.equal(bad.cost.assumptions.typical_output_tokens, 500);
  });
});

describe("BK005 severity follows the path's per-user limit", () => {
  const LIMIT = `import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
export const ratelimit = new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(20, "1 m") });
`;
  const r = scan(writeProject({
    ...base,
    "lib/ratelimit.ts": LIMIT,
    "app/api/limited/route.ts": `import { headers } from "next/headers";
import { generateText } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const { success } = await ratelimit.limit(session.user.id);
  if (!success) return new Response("slow down", { status: 429 });
  const { text } = await generateText({ model: anthropic("claude-sonnet-5-5"), prompt: await req.text(), maxOutputTokens: 128000 });
  return Response.json(text);
}
`,
  }), { date: "2026-12-12" });

  test("with a per-user limit, BK005 is Low and does not raise the verdict", () => {
    assert.deepEqual(r.findings.map((f) => `${f.rule} ${f.tier} ${f.severity}`), ["BK005 confirmed Low"], brief(r));
    assert.equal(r.cost.verdict, "NO CONFIRMED SERIOUS LEAKS");
    assert.equal(r.stats.severity.Low, 1);
    assert.equal(r.stats.severity.High, 0);
  });

  test("the worst case at the per-user limit uses typical cost, never the ceiling", () => {
    const w = r.cost.headline.worst;
    assert.equal(w.unbounded, false);
    const calls = 20 * 60 * 24 * 30; // 864,000 requests a month
    near(w.money.low, calls * (0.002 + 500 * 10 / 1e6)); // sonnet $2 / $10 at 500 tokens: $0.007
    near(w.money.high, calls * 0.007);
    assert.match(w.money.working.join("\n"), /20 requests per 60 seconds/);
  });

  test("on a path with a confirmed BK001 or BK002, BK005 stays High", () => {
    const x = scan(writeProject({ ...base, ...ROUTES }), { date: "2026-12-12" });
    assert.equal(one(x, "BK005", "app/api/open/route.ts").severity, "High");
    assert.equal(one(x, "BK005", "app/api/nocap/route.ts").severity, "High");
  });

  test("a needs-review BK002 does not make BK005 High", () => {
    const x = scan(writeProject({
      ...base,
      "app/api/team/route.ts": `import { generateText } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import { withTeam } from "@acme/edge-auth";
import { auth } from "@/lib/auth";
import { headers } from "next/headers";
export const POST = withTeam(async (req: Request) => {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const { text } = await generateText({ model: anthropic("claude-sonnet-5-5"), prompt: await req.text() });
  return Response.json(text);
});
`,
    }), { date: "2026-12-12" });
    const b2 = one(x, "BK002", "app/api/team/route.ts");
    assert.equal(b2.tier, "needs-review", brief(x));
    assert.equal(one(x, "BK005", "app/api/team/route.ts").severity, "Low");
  });
});
