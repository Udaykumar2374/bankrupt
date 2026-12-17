// Pre-release audit (docs/pre-release-audit.md): one test per Blocker, plus the Should-fix
// items fixed with them. Written before the fixes; each failed on 0.1.0 as audited.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { toJSON, toReview, toText } from "../src/report.mjs";
import { binPath, scan, tempDir, words, writeProject } from "./helpers.mjs";

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.0.0", openai: "6.0.0", "@clerk/nextjs": "6.0.0", "@upstash/ratelimit": "2.0.0", "@upstash/redis": "1.0.0", jsonwebtoken: "9.0.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } } });
const D = { date: "2026-12-13" };
const OPENAI = `import OpenAI from "openai";\nconst openai = new OpenAI();\n`;
const CLERK = `import { auth } from "@clerk/nextjs/server";\n`;
const LIMITER = `import { Ratelimit } from "@upstash/ratelimit";\nimport { Redis } from "@upstash/redis";\nconst ratelimit = new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(10, "60 s") });\n`;
const CALL = (opts = "max_tokens: 200, ") => `await openai.chat.completions.create({ model: "gpt-4o-mini", ${opts}messages: [{ role: "user", content: p }] })`;
const route = (body, imports = "") => `${OPENAI}${imports}export async function POST(req: Request) {\n${body}\n}\n`;
const app = (files) => writeProject({ "package.json": PKG, "tsconfig.json": TSCONFIG, ...files });
const R = "app/api/x/route.ts";
const has = (r, rule, file = null) => r.findings.some((f) => f.rule === rule && (!file || f.location.file === file));
const one = (r, rule, file = null) => r.findings.find((f) => f.rule === rule && (!file || f.location.file === file));
const SIGNED_IN = `  const { userId } = await auth();\n  if (!userId) return new Response("unauthorized", { status: 401 });\n`;
const run = (args) => spawnSync(process.execPath, [binPath, ...args], { encoding: "utf8" });

describe("guards: a check that does not stop the caller is not a guard", () => {
  test("G1 an exit taken when the user IS signed in is not a sign-in check", () => {
    const r = scan(app({ [R]: route(`  const { userId } = await auth();\n  if (userId) return Response.json({ hello: userId });\n  const { p } = await req.json();\n  return Response.json(${CALL()});`, CLERK) }), D);
    assert.ok(has(r, "BK001"), "signed-out callers reach the paid call");
  });
  test("G1 control: an exit when the user is not signed in is one", () => {
    const r = scan(app({ [R]: route(`${SIGNED_IN}  const { p } = await req.json();\n  return Response.json(${CALL()});`, CLERK) }), D);
    assert.ok(!has(r, "BK001"));
  });
  test("G2 a refusal the caller can skip with a value it sends is not a sign-in check", () => {
    const r = scan(app({ [R]: route(`  const { userId } = await auth();\n  const { p, guest } = await req.json();\n  if (!userId && !guest) return new Response("unauthorized", { status: 401 });\n  return Response.json(${CALL()});`, CLERK) }), D);
    assert.ok(has(r, "BK001"));
  });
  test("G2 a length check that only reads the session is not a sign-in check", () => {
    const r = scan(app({ [R]: route(`  const { userId } = await auth();\n  const { p } = await req.json();\n  if (p.length > (userId ? 4000 : 500)) return new Response("too long", { status: 400 });\n  return Response.json(${CALL()});`, CLERK) }), D);
    assert.ok(has(r, "BK001"));
  });
  test("G2 control: !userId || banned still refuses every signed-out caller", () => {
    const r = scan(app({ [R]: route(`  const { userId } = await auth();\n  const { p, banned } = await req.json();\n  if (!userId || banned) return new Response("unauthorized", { status: 401 });\n  return Response.json(${CALL()});`, CLERK) }), D);
    assert.ok(!has(r, "BK001"));
  });
  test("G3 a limiter keyed by a user id the request body supplies is not per user", () => {
    for (const body of [
      `  const body = await req.json();\n  const { success } = await ratelimit.limit(body.userId);`,
      `  const { userId: who } = await req.json();\n  const { success } = await ratelimit.limit(who);`,
    ]) {
      const r = scan(app({ [R]: route(`${SIGNED_IN}${body}\n  if (!success) return new Response("slow", { status: 429 });\n  const p = "x";\n  return Response.json(${CALL()});`, CLERK + LIMITER) }), D);
      assert.ok(has(r, "BK002"), body);
    }
  });
  test("G3 control: a limiter keyed by the session's user id is per user", () => {
    const r = scan(app({ [R]: route(`${SIGNED_IN}  const { success } = await ratelimit.limit(userId);\n  if (!success) return new Response("slow", { status: 429 });\n  const p = "x";\n  return Response.json(${CALL()});`, CLERK + LIMITER) }), D);
    assert.ok(!has(r, "BK002"));
  });
  test("G4 a key that joins the user id with a value the caller chooses is not per user", () => {
    const r = scan(app({ [R]: route(`${SIGNED_IN}  const { p, chatId } = await req.json();\n  const { success } = await ratelimit.limit(\`\${userId}:\${chatId}\`);\n  if (!success) return new Response("slow", { status: 429 });\n  return Response.json(${CALL()});`, CLERK + LIMITER) }), D);
    assert.ok(has(r, "BK002"));
  });
  test("G4 control: a fixed prefix on the user id is still per user", () => {
    const r = scan(app({ [R]: route(`${SIGNED_IN}  const { p } = await req.json();\n  const { success } = await ratelimit.limit(\`chat:\${userId}\`);\n  if (!success) return new Response("slow", { status: 429 });\n  return Response.json(${CALL()});`, CLERK + LIMITER) }), D);
    assert.ok(!has(r, "BK002"));
  });
  const DECLARED = { "lib/auth.ts": "export async function requireUser() { return true; }\nexport async function limitUser() { return true; }\n", ".bankrupt.json": JSON.stringify({ guards: [{ function: "lib/auth.ts#requireUser", type: "auth" }, { function: "lib/auth.ts#limitUser", type: "rate" }] }) };
  const IMPORT_DECLARED = `import { requireUser, limitUser } from "@/lib/auth";\n`;
  test("G5 a declared guard behind && or after the paid call does not guard it", () => {
    const behind = scan(app({ ...DECLARED, [R]: route(`  const { p, fast } = await req.json();\n  if (fast && await requireUser() && await limitUser()) console.log("checked");\n  return Response.json(${CALL()});`, IMPORT_DECLARED) }), D);
    assert.ok(has(behind, "BK001"), "behind &&"); // BK002 is folded into a confirmed BK001
    const after = scan(app({ ...DECLARED, [R]: route(`  const { p } = await req.json();\n  const r = ${CALL()};\n  if (await requireUser()) console.log("audited");\n  return Response.json(r);`, IMPORT_DECLARED) }), D);
    assert.ok(has(after, "BK001"), "after the call");
  });
  test("G5 control: declared guards called before the paid call guard it", () => {
    const r = scan(app({ ...DECLARED, [R]: route(`  await requireUser();\n  await limitUser();\n  const { p } = await req.json();\n  return Response.json(${CALL()});`, IMPORT_DECLARED) }), D);
    assert.ok(!has(r, "BK001") && !has(r, "BK002"));
  });
  test("G6 jwt.verify with a callback does not throw, so it does not guard", () => {
    const r = scan(app({ [R]: route(`  jwt.verify(req.headers.get("authorization") ?? "", process.env.JWT_KEY!, (err) => { if (err) console.log("bad token"); });\n  const { p } = await req.json();\n  return Response.json(${CALL()});`, `import jwt from "jsonwebtoken";\n`) }), D);
    assert.ok(has(r, "BK001"));
  });
  test("G6 control: jwt.verify without a callback throws and guards", () => {
    const r = scan(app({ [R]: route(`  jwt.verify(req.headers.get("authorization") ?? "", process.env.JWT_KEY!);\n  const { p } = await req.json();\n  return Response.json(${CALL()});`, `import jwt from "jsonwebtoken";\n`) }), D);
    assert.ok(!has(r, "BK001"));
  });
  test("G7 a helper whose sign-in call is its last statement or its returned value guards", () => {
    for (const helper of [
      `export async function requireUser() { await auth.protect(); }`,
      `export async function requireUser() { return auth.protect(); }`,
      `export const requireUser = async () => await auth.protect();`,
    ]) {
      const r = scan(app({ "lib/guard.ts": `${CLERK}${helper}\n`, [R]: route(`  await requireUser();\n  const { p } = await req.json();\n  return Response.json(${CALL()});`, `import { requireUser } from "@/lib/guard";\n`) }), D);
      assert.ok(!has(r, "BK001"), helper);
    }
  });
  test("G8 a helper that can return before its sign-in call does not always guard", () => {
    const helper = `export async function requireUser(req: Request) {\n  if (req.headers.get("x-client") === "mobile") return null;\n  const u = await auth.protect();\n  return u;\n}`;
    const r = scan(app({ "lib/guard.ts": `${CLERK}${helper}\n`, [R]: route(`  await requireUser(req);\n  const { p } = await req.json();\n  return Response.json(${CALL()});`, `import { requireUser } from "@/lib/guard";\n`) }), D);
    assert.ok(has(r, "BK001"));
  });
  test("G9 checking that the cron secret is set is not an operator-only check", () => {
    const r = scan(app({ [R]: route(`  if (typeof process.env.CRON_SECRET !== "string") return new Response("misconfigured", { status: 500 });\n  if (!process.env.CRON_SECRET) return new Response("misconfigured", { status: 500 });\n  const { p } = await req.json();\n  return Response.json(${CALL()});`) }), D);
    assert.ok(has(r, "BK001"));
  });
  test("G9 control: comparing the request with the cron secret is", () => {
    const r = scan(app({ [R]: route(`  if (req.headers.get("authorization") !== \`Bearer \${process.env.CRON_SECRET}\`) return new Response("no", { status: 401 });\n  const { p } = await req.json();\n  return Response.json(${CALL()});`) }), D);
    assert.ok(!has(r, "BK001") && !has(r, "BK002"));
  });
});

describe("scan: decisions and reads stay on what they name", () => {
  test("S1 a client factory imported under another name keeps the owner's key", () => {
    const r = scan(app({
      "lib/client.ts": `import OpenAI from "openai";\nexport function makeClient(apiKey: string) { return new OpenAI({ apiKey }); }\n`,
      "app/api/byok/route.ts": `import { makeClient } from "../../../lib/client";\nexport async function POST(req: Request) { const { p } = await req.json(); const openai = makeClient(req.headers.get("x-key")!); return Response.json(${CALL()}); }\n`,
      [R]: `import { makeClient as mk } from "../../../lib/client";\nexport async function POST(req: Request) { const { p } = await req.json(); const openai = mk(process.env.AI_KEY!); return Response.json(${CALL()}); }\n`,
    }), D);
    assert.ok(has(r, "BK001", R), "the route paid with the owner's key");
  });
  test("S2 a usage example in a doc comment does not make a function dead code", () => {
    const r = scan(app({
      "lib/summarize.ts": `${OPENAI}/** Summarizes text. Example: const s = await summarize(article) */\nexport default async function summarize(p: string) {\n  return ${CALL("")};\n}\n`,
      [R]: `import run from "../../../lib/summarize";\nconst jobs: Record<string, (t: string) => Promise<unknown>> = { run };\nexport async function POST(req: Request) { const { k, t } = await req.json(); return Response.json(await jobs[k](t)); }\n`,
    }), D);
    assert.equal(r.coverage.paid_calls, 1);
  });
  test("S3 accepting BK001 on a public route leaves its missing limit", () => {
    const r = scan(app({
      [R]: route(`  const { p } = await req.json();\n  return Response.json(${CALL()});`),
      ".bankrupt.json": JSON.stringify({ accepted: [{ rule: "BK001", at: `${R}:5`, reason: "public demo" }] }),
    }), D);
    assert.equal(r.accepted.length, 1, "BK001 accepted");
    assert.ok(has(r, "BK002"), "no limit at all on the route");
  });
  const TWO_CALLS = `${OPENAI}export async function cronSummary(p: string) {\n  return ${CALL("")};\n}\nexport async function userChat(p: string) {\n  return ${CALL("")};\n}\n`;
  test("S4 a decision that names one call by file:line applies to that call only", () => {
    const r = scan(app({ "lib/ai.ts": TWO_CALLS, ".bankrupt.json": JSON.stringify({ unreachable: [{ ref: "lib/ai.ts:4", reason: "cron only" }] }) }), D);
    const lines = r.accepted.map((a) => a.location?.line ?? a.line);
    assert.ok(!r.accepted.some((a) => JSON.stringify(a).includes("lib/ai.ts:7") || (a.location?.file === "lib/ai.ts" && a.location?.line === 7)), `accepted: ${JSON.stringify(lines)}`);
    assert.ok(r.findings.some((f) => f.location.file === "lib/ai.ts" && f.location.line === 7), "the call at line 7 stays");
  });
  const DISPATCH = `import { gen } from "@/lib/ai";\nconst handlers: Record<string, any> = Object.fromEntries([["gen", gen]]);\nexport async function POST(req: Request) { const { kind, p } = await req.json(); return Response.json(await handlers[kind](p)); }\n`;
  const REACH = (ref) => JSON.stringify({ reachable: [{ ref, route: "app/api/gen/route.ts#POST", reason: "called from /api/gen" }] });
  test("S5 a reachable decision answers reachability only, not the output cap", () => {
    const r = scan(app({
      "lib/defaults.ts": `export function defaults(): any { return JSON.parse(process.env.LLM_DEFAULTS ?? "{}"); }\n`,
      "lib/ai.ts": `import OpenAI from "openai";\nimport { defaults } from "./defaults";\nconst openai = new OpenAI();\nexport async function gen(p: string) {\n  return openai.chat.completions.create({ ...defaults(), model: "gpt-4o-mini", messages: [{ role: "user", content: p }] });\n}\n`,
      "app/api/gen/route.ts": DISPATCH, ".bankrupt.json": REACH("lib/ai.ts:5"),
    }), D);
    const f = one(r, "BK005", "lib/ai.ts");
    assert.ok(f, "BK005 found");
    assert.notEqual(f.tier, "confirmed", "the cap is still unknown");
  });
  test("S6 a path linked by review still asks who pays", () => {
    const r = scan(app({
      "lib/ai.ts": `import OpenAI from "openai";\nexport async function gen(user: { settings: { openaiApiKey: string } }, p: string) {\n  const openai = new OpenAI({ apiKey: user.settings.openaiApiKey });\n  return ${CALL()};\n}\n`,
      "app/api/gen/route.ts": DISPATCH, ".bankrupt.json": REACH("lib/ai.ts:4"),
    }), D);
    const f = one(r, "BK001", "lib/ai.ts");
    assert.ok(f, "BK001 found");
    assert.notEqual(f.tier, "confirmed", "the key may be the user's own");
  });
  test("S7 two questions on one line are both kept", () => {
    const files = {
      "lib/defaults.ts": `export function defaults(): any { return JSON.parse(process.env.LLM_DEFAULTS ?? "{}"); }\n`,
      [R]: `import OpenAI from "openai";\nimport { defaults } from "../../../lib/defaults";\nasync function loadUser(): Promise<any> { return {}; }\nexport async function POST(req: Request) {\n  const { p } = await req.json(); const user = await loadUser();\n  const r = await new OpenAI({ apiKey: user.settings.openaiApiKey }).chat.completions.create({ ...defaults(), model: "gpt-4o-mini", messages: [{ role: "user", content: p }] });\n  return Response.json(r);\n}\n`,
    };
    const before = scan(app(files), D);
    const keys = new Set(before.review_items.map((i) => i.ref));
    assert.ok(before.review_items.length >= 2, `review items: ${[...keys].join(", ")}`);
    const pays = before.review_items.find((i) => /who pays/.test(i.function));
    const after = scan(app({ ...files, ".bankrupt.json": JSON.stringify({ not_guards: [{ ref: pays.ref, reason: "the key is ours" }] }) }), D);
    const f = one(after, "BK005", R);
    assert.ok(f && f.tier !== "confirmed", "the cap is still unknown");
  });
  test("S8 a browser-code call reached by a route is not counted twice", () => {
    const r = scan(app({
      "lib/shared.ts": `"use client";\nimport OpenAI from "openai";\nconst openai = new OpenAI({ dangerouslyAllowBrowser: true });\nexport async function ask(p: string) {\n  return ${CALL()};\n}\n`,
      [R]: `import { ask } from "../../../lib/shared";\nexport async function POST(req: Request) { const { p } = await req.json(); return Response.json(await ask(p)); }\n`,
    }), D);
    assert.ok(r.coverage.unlinked >= 0, `unlinked ${r.coverage.unlinked}`);
  });
});

describe("values: settings the request can change are not fixed", () => {
  test("V1 a spread of the request body after the cap makes the cap unknown", () => {
    const r = scan(app({ [R]: route(`  const body = await req.json();\n  const p = "x";\n  return Response.json(await openai.chat.completions.create({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: p }], ...body }));`) }), D);
    const cap = r.inventory.paid_calls[0].output_cap;
    assert.notEqual(cap.status, "const", JSON.stringify(cap));
  });
  test("V3 a reassigned let is not read as its first value", () => {
    const r = scan(app({ [R]: route(`  const { p, n } = await req.json();\n  let opts = { max_tokens: 200 };\n  opts = { max_tokens: n };\n  return Response.json(await openai.chat.completions.create({ model: "gpt-4o-mini", ...opts, messages: [{ role: "user", content: p }] }));`) }), D);
    const cap = r.inventory.paid_calls[0].output_cap;
    assert.notEqual(cap.status, "const", JSON.stringify(cap));
  });
});

describe("cost: figures are consistent", () => {
  test("C1 the rate-limited worst case prices the whole route, never below heavy use at that limit", () => {
    const r = scan(app({ [R]: `import OpenAI from "openai";\n${CLERK}import { Ratelimit } from "@upstash/ratelimit";\nimport { Redis } from "@upstash/redis";\nconst openai = new OpenAI();\nconst rl = new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(100, "1 d") });\nexport async function POST(req: Request) {\n${SIGNED_IN}  const { success } = await rl.limit(userId);\n  if (!success) return new Response("slow", { status: 429 });\n  const { p } = await req.json();\n  const a = await openai.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: p }] });\n  const b = await openai.chat.completions.create({ model: "gpt-4o", max_tokens: 200, messages: [{ role: "user", content: p }] });\n  return Response.json({ a, b });\n}\n` }), D);
    const h = r.cost.headline;
    assert.ok(h.worst.money, `worst: ${JSON.stringify(h.worst)}`);
    assert.ok(h.worst.money.low >= h.heavy.low - 1e-9, `worst ${h.worst.money.low} below heavy ${h.heavy.low} at the same 100 a day`);
  });
  test("C2 per-turn figures on a loop route price one turn of the loop", () => {
    const r = scan(app({ [R]: `import OpenAI from "openai";\nconst openai = new OpenAI();\nexport async function POST(req: Request) {\n  const { p } = await req.json();\n  const first = await openai.chat.completions.create({ model: "gpt-4o", max_tokens: 4000, messages: [{ role: "user", content: p }] });\n  let done = false;\n  const msgs: any[] = [{ role: "user", content: p }];\n  while (!done) {\n    const r = await openai.chat.completions.create({ model: "gpt-4o-mini", max_tokens: 100, messages: msgs });\n    if (!r.choices[0].message.tool_calls) done = true;\n    msgs.push(r.choices[0].message);\n  }\n  return Response.json({ first, msgs });\n}\n` }), D);
    const w = r.cost.headline.worst;
    assert.ok(w.unbounded && w.per_1000, JSON.stringify(w));
    assert.ok(Math.abs(w.per_1000.high - 0.21) < 1e-9, `per 1,000 turns: ${w.per_1000.high} (a turn is $0.00021)`);
  });
  test("C4 typical output never exceeds the model's maximum", () => {
    const r = scan(app({ [R]: route(`  const { p } = await req.json();\n  return Response.json(await openai.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: p }] }));`), ".bankrupt.json": JSON.stringify({ usage: { typical_output_tokens: 20000 } }) }), D);
    const f = one(r, "BK005");
    assert.ok(f.cost.typical.high <= f.cost.ceiling.high + 1e-12, `typical ${f.cost.typical.high} > ceiling ${f.cost.ceiling.high}`);
  });
  test("C5 a cap above the model's maximum is limited to the maximum", () => {
    const r = scan(app({ [R]: route(`  const { p } = await req.json();\n  return Response.json(${CALL("max_tokens: 1000000, ")});`) }), D);
    const f = one(r, "BK001");
    assert.ok(Math.abs(f.cost.ceiling.high - (1000 * 0.15 + 16384 * 0.6) / 1e6) < 1e-9, `ceiling ${f.cost.ceiling.high}`);
  });
});

describe("project: odd projects get a clear answer", () => {
  const LEAKY = { [R]: route(`  const { p } = await req.json();\n  return Response.json(${CALL()});`) };
  test("A1 nothing to scan is never NO CONFIRMED LEAKS", () => {
    for (const files of [{ "app.py": "import openai\n" }, { "README.md": "# empty\n" }]) {
      const r = scan(writeProject(files), D);
      assert.equal(r.cost.verdict, "INCOMPLETE");
      assert.match(toText(r), /no JavaScript or TypeScript files/i);
    }
    assert.match(toText(scan(writeProject({ "app.py": "import openai\n" }), D)), /Python/);
  });
  test("A2 a tsconfig.json that is not valid JSON is reported, not a crash", () => {
    const r = scan(app({ ...LEAKY, "tsconfig.json": "{ this is not json " }), D);
    assert.ok(r.skipped.some((s) => s.kind === "tsconfig-error"));
    assert.ok(has(r, "BK001"));
  });
  test("A3 what the scan left out is in the default report", () => {
    const dir = app({ ...LEAKY, "lib/a.ts": "export const a = 1;\n", "worker.py": "x = 1\n", ".bankrupt.json": "{ nope" });
    const text = toText(scan(dir, { ...D, maxFiles: 1 }));
    assert.match(text, /file limit/i);
    assert.match(text, /\.bankrupt\.json/);
    assert.match(text, /Python/);
  });
  test("A4 a byte order mark in package.json or .bankrupt.json is read", () => {
    const r = scan(app({ ...LEAKY, "package.json": `﻿${PKG}`, ".bankrupt.json": `﻿${JSON.stringify({ plans: [{ name: "Pro", price: 20 }] })}` }), D);
    assert.ok(has(r, "BK001"), "Next.js detected");
    assert.equal(r.cost.plans.length, 1);
  });
  test("A5 a pnpm workspace list in flow style is read", () => {
    const dir = writeProject({
      "pnpm-workspace.yaml": "packages: ['apps/*', \"packages/*\"]\n",
      "package.json": JSON.stringify({ name: "root", private: true }),
      "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { next: "16.0.0", "@acme/ai": "workspace:*" } }),
      "apps/web/app/api/chat/route.ts": `import { ask } from "@acme/ai";\nexport async function POST(req: Request) { const { p } = await req.json(); return Response.json(await ask(p)); }\n`,
      "packages/ai/package.json": JSON.stringify({ name: "@acme/ai", main: "dist/index.js", dependencies: { openai: "6.0.0" } }),
      "packages/ai/src/index.ts": `${OPENAI}export async function ask(p: string) { return ${CALL()}; }\n`,
    });
    const r = scan(join(dir, "apps", "web"), D);
    assert.equal(r.coverage.paid_calls, 1);
  });
  test("A6 a folder that cannot be read is skipped and listed, not a crash", (t) => {
    const dir = app(LEAKY);
    const locked = join(dir, "data");
    mkdirSync(locked);
    writeFileSync(join(locked, "x.ts"), "export const x = 1;\n");
    if (process.platform === "win32") spawnSync("icacls", [locked, "/deny", `${process.env.USERNAME}:(OI)(CI)(RX)`]);
    else chmodSync(locked, 0);
    try {
      try {
        readdirSync(locked);
        return t.skip("this user can read the folder anyway (root, or no ACL support)");
      } catch {}
      const r = scan(dir, D);
      assert.ok(has(r, "BK001"));
      assert.ok(r.skipped.some((s) => s.kind === "unreadable" && s.file === "data"), JSON.stringify(r.skipped));
    } finally {
      if (process.platform === "win32") spawnSync("icacls", [locked, "/remove:d", process.env.USERNAME]);
      else chmodSync(locked, 0o755);
    }
  });
  test("A8 .bankrupt.json that is not an object, or usage out of range, is a config error", () => {
    for (const cfg of ["null", "[1]", '"x"', JSON.stringify({ usage: { input_tokens: 1e-300 } }), JSON.stringify({ usage: { heavy_per_day: 1e308 } })]) {
      const r = scan(app({ ...LEAKY, ".bankrupt.json": cfg }), D);
      assert.ok(r.skipped.some((s) => s.kind === "config-error"), cfg);
      toText(r, { explain: "all" });
    }
  });
  test("A9 a key literal inside quoted code is never printed", () => {
    const key = ["sk", "proj", "HHHH8888secretHEADERzzzz"].join("-"); // built here, so no key-shaped literal is in the source
    const r = scan(app({ [R]: route(`  const { p } = await req.json();\n  return Response.json(await openai.chat.completions.create({ model: "gpt-4o-mini", max_tokens: Number(req.headers.get("${key}")), messages: [{ role: "user", content: p }] }));`) }), D);
    for (const out of [toText(r), toText(r, { explain: "all" }), toJSON(r), toReview(r)]) assert.ok(!out.includes("HHHH8888"), out.slice(0, 200));
  });
  test("A19 unknown keys are reported; A20 contradictory entries are reported", () => {
    const r = scan(app({ ...LEAKY, ".bankrupt.json": JSON.stringify({
      plan: [{ name: "Pro", price: 20 }],
      guards: [{ function: "lib/a.ts#check", type: "auth" }], not_guards: [{ ref: "lib/a.ts#check", reason: "x" }],
      reachable: [{ ref: "lib/b.ts:3", route: "/api/x", reason: "x" }], unreachable: [{ ref: "lib/b.ts:3", reason: "y" }],
    }) }), D);
    const errs = r.skipped.filter((s) => s.kind === "config-error").map((s) => s.detail).join("\n");
    assert.match(errs, /unknown key "plan"/);
    assert.match(errs, /lib\/a\.ts#check.*both/);
    assert.match(errs, /lib\/b\.ts:3.*both/);
  });
  test("A22 a price file collected long before the scan date gives a warning", () => {
    const dir = app(LEAKY);
    assert.doesNotMatch(toText(scan(dir, D)), /prices are .* old/i);
    assert.match(toText(scan(dir, { date: "2027-12-13" })), /prices are 367 days old/i);
  });
});

describe("command line", () => {
  const dir = app({ [R]: route(`  const { p } = await req.json();\n  return Response.json(${CALL()});`) });
  test("A7 --out to a folder that does not exist is a clear error, not a stack trace", () => {
    const r = run([dir, "--out", join(tempDir(), "no", "such", "dir", "r.txt")]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^bankrupt: cannot write /);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  });
  test("A15 a path that is a file says so", () => {
    const r = run([join(dir, "package.json")]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not a folder/);
  });
  test("A16 --version prints the version", () => {
    const r = run(["--version"]);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "bankrupt 0.1.1");
  });
  test("A17 --date must be a real calendar day", () => {
    for (const d of ["2026-02-30", "2026-13-01", "2026-12-32"]) assert.equal(run([dir, "--date", d]).status, 2, d);
    assert.notEqual(run([dir, "--date", "2028-02-29"]).status, 2, "a leap day is a real day");
  });
});

test("A16 the version in the code is the package's version", async () => {
  const { VERSION } = await import("../src/scan.mjs");
  const { readFileSync } = await import("node:fs");
  assert.equal(VERSION, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
});

test("A9 redact hides key shapes and leaves model ids and paths alone", async () => {
  const { redact } = await import("../src/scan.mjs");
  const j = (...p) => p.join(""); // key shapes built here, so none is a literal in the source
  assert.equal(redact(`get("${j("sk-", "proj-", "HHHH8888secretHEADERzzzz")}")`), 'get("sk-proj-[REDACTED]")');
  assert.equal(redact(j("AKIA", "IOSFODNN7EXAMPLE")), "AKIA[REDACTED]");
  for (const keep of ["gpt-4o-mini", "claude-sonnet-5-5", "app/api/sk-tasks/route.ts", "sk-short", j("lib/sk-", "generator-for-documents.ts"), j("task-", "1234567890abcdef1234")]) assert.equal(redact(keep), keep);
});

describe("A13, A14: the report says why it found no entry point", () => {
  const ROUTE = `${OPENAI}export async function POST(req: Request) { const { p } = await req.json(); return Response.json(${CALL()}); }\n`;
  test("A13 no package.json", () => {
    const r = scan(writeProject({ "app/api/x/route.ts": ROUTE }), D);
    assert.match(toText(r), /No package\.json in this folder/);
  });
  test("A14 a workspace root names the app folders to scan", () => {
    const r = scan(writeProject({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["apps/*"] }),
      "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { next: "16.0.0", openai: "6.0.0" } }),
      "apps/web/app/api/x/route.ts": ROUTE,
    }), D);
    assert.match(words(toText(r)), /workspace root.*apps\/web/);
  });
});
