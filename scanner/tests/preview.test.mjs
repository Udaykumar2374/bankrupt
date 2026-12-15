// Fixes for the 0.1.0 preview, from the release check (docs/release-check.md, section 6):
// 1. code outside the scan root (workspace packages, relative imports) is scanned when it can be
//    resolved, and named under "Not checked" when it cannot; unread code that uses a paid SDK
//    makes the scan INCOMPLETE;
// 2. who pays: a call made with the user's own API key is not the owner's cost;
// 3. a rate limit keyed by a value the scanner cannot place is a review item, not a per-user guard.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { toReview, toText } from "../src/report.mjs";
import { scan, words, writeProject } from "./helpers.mjs";

const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.severity} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.route}` : ""}`).join("\n");
const DATE = { date: "2026-12-13" };
const json = (o) => JSON.stringify(o);
const TSCONFIG = json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });

// ---------- 1. code outside the scan root ----------

const APP_PKG = (deps = {}) => json({ name: "web", dependencies: { next: "16.5.1", "@acme/llm": "workspace:*", ...deps } });
const LLM_PKG = (deps = { ai: "7.1.4", "@ai-sdk/openai": "4.0.133" }) => json({
  name: "@acme/llm", private: true, main: "./dist/index.js", types: "./dist/index.d.ts",
  exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.mjs" }, "./summary": { types: "./dist/summary.d.ts", import: "./dist/summary.mjs" } },
  dependencies: deps,
});
const LLM_SRC = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export async function answer(prompt: string) {
  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt }); // #paid
  return text;
}
`;
const SUMMARY_SRC = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export async function summarize(prompt: string) {
  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 200 });
  return text;
}
`;
const ROUTE = (imp, call) => `${imp}
export async function POST(req: Request) {
  return Response.json(await ${call}(await req.text()));
}
`;
const monorepo = (extra = {}) => writeProject({
  "pnpm-workspace.yaml": "packages:\n  - \"apps/*\"\n  - 'packages/*'\n",
  "package.json": json({ name: "repo", private: true }),
  "apps/web/package.json": APP_PKG(),
  "apps/web/tsconfig.json": TSCONFIG,
  "apps/web/app/api/chat/route.ts": ROUTE(`import { answer } from "@acme/llm";`, "answer"),
  "packages/llm/package.json": LLM_PKG(),
  "packages/llm/src/index.ts": LLM_SRC,
  "packages/llm/src/summary.ts": SUMMARY_SRC,
  ...extra,
});

describe("1. code outside the scan root", () => {
  test("a workspace package whose exports point at an unbuilt dist/ is read from its source, and its paid call is traced to the route", () => {
    const dir = monorepo();
    const r = scan(join(dir, "apps/web"), DATE);
    const pc = r.inventory.paid_calls.map((p) => `${p.location.file}:${p.location.line}`);
    assert.deepEqual(pc, ["../../packages/llm/src/index.ts:4"]);
    assert.equal(r.inventory.paid_calls[0].reached_from.length, 1, json(r.inventory.paid_calls[0]));
    assert.ok(r.findings.some((f) => f.rule === "BK001" && f.tier === "confirmed" && f.entry?.route === "/api/chat"), brief(r));
    assert.deepEqual(r.coverage.not_read_code, []);
    assert.equal(r.coverage.files_outside_root, 1);
    assert.equal(r.cost.verdict, "HIGH RISK");
  });

  test("an exports subpath is mapped to its source file", () => {
    const dir = monorepo({ "apps/web/app/api/chat/route.ts": ROUTE(`import { summarize } from "@acme/llm/summary";`, "summarize") });
    const r = scan(join(dir, "apps/web"), DATE);
    assert.deepEqual(r.inventory.paid_calls.map((p) => `${p.location.file}:${p.location.line}`), ["../../packages/llm/src/summary.ts:4"]);
    assert.equal(r.inventory.paid_calls[0].reached_from.length, 1);
  });

  test("a relative import that leaves the scan root is read", () => {
    const dir = writeProject({
      "web/package.json": json({ name: "web", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133" } }),
      "web/tsconfig.json": TSCONFIG,
      "web/app/api/chat/route.ts": ROUTE(`import { answer } from "../../../../shared/llm";`, "answer"),
      "shared/llm.ts": LLM_SRC,
    });
    const r = scan(join(dir, "web"), DATE);
    assert.deepEqual(r.inventory.paid_calls.map((p) => `${p.location.file}:${p.location.line}`), ["../shared/llm.ts:4"]);
    assert.ok(r.findings.some((f) => f.rule === "BK001" && f.entry?.route === "/api/chat"), brief(r));
  });

  test("a workspace package with no source to read, that lists a paid SDK, is named under Not checked and makes the scan INCOMPLETE", () => {
    const dir = monorepo({ "packages/llm/src/index.ts": null, "packages/llm/src/summary.ts": null, "packages/llm/dist/index.d.ts": "export declare function answer(p: string): Promise<string>;\n" });
    const r = scan(join(dir, "apps/web"), DATE);
    assert.equal(r.stats.paid_calls, 0);
    assert.deepEqual(r.coverage.not_read_code.map((x) => [x.name, x.kind, x.paid_sdk]), [["@acme/llm", "workspace-package", ["@ai-sdk/openai", "ai"]]]);
    assert.equal(r.coverage.incomplete, true);
    assert.equal(r.cost.verdict, "INCOMPLETE");
    const text = toText(r);
    assert.match(words(text), /SCAN INCOMPLETE: .*1 local package that uses a paid SDK could not be read: @acme\/llm\./);
    assert.match(words(text), /Verdict: INCOMPLETE The scan could not check enough to give a verdict\. Still open: 1 local package that uses a paid SDK not read/);
  });

  test("unread local code with no paid SDK is still named under Not checked, but does not make the scan incomplete", () => {
    const dir = monorepo({
      "apps/web/package.json": APP_PKG({ "@acme/ui": "workspace:*" }),
      "apps/web/app/api/chat/route.ts": `import { cn } from "@acme/ui";\nexport async function GET() { return Response.json(cn("a")); }\n`,
      "packages/ui/package.json": json({ name: "@acme/ui", exports: { ".": "./dist/index.js" }, dependencies: { clsx: "2.0.0" } }),
    });
    const r = scan(join(dir, "apps/web"), DATE);
    assert.deepEqual(r.coverage.not_read_code.map((x) => [x.name, x.paid_sdk]), [["@acme/ui", []]]);
    assert.equal(r.coverage.incomplete, false);
    assert.equal(r.cost.verdict, "NO CONFIRMED LEAKS");
    assert.match(words(toText(r)), /Not checked: 0 paid calls no route reaches; 0 routes whose handler the scanner could not read; local code not read: @acme\/ui; paid services the rules do not cover\./);
  });

  test("a relative import out of the scan root that cannot be resolved is named under Not checked", () => {
    const dir = writeProject({
      "web/package.json": json({ name: "web", dependencies: { next: "16.5.1" } }),
      "web/tsconfig.json": TSCONFIG,
      "web/app/api/x/route.ts": `import { wiring } from "../../../../.gen/wiring";\nexport async function GET() { return Response.json(wiring); }\n`,
    });
    const r = scan(join(dir, "web"), DATE);
    assert.deepEqual(r.coverage.not_read_code.map((x) => [x.name, x.kind, x.paid_sdk]), [["../.gen/wiring", "local-import", null]]);
    assert.equal(r.coverage.incomplete, false);
  });

  test("a parent folder that is not this app's workspace is ignored", () => {
    // The workspace globs do not include "tools/*", so "tools/web" is not one of its packages.
    const dir = monorepo({ "tools/web/package.json": APP_PKG(), "tools/web/tsconfig.json": TSCONFIG, "tools/web/app/api/chat/route.ts": ROUTE(`import { answer } from "@acme/llm";`, "answer") });
    const r = scan(join(dir, "tools/web"), DATE);
    assert.equal(r.stats.paid_calls, 0);
    assert.equal(r.coverage.files_outside_root, 0);
  });

  test("scanning the workspace root itself maps workspace packages to their source", () => {
    // The root is the Next.js app here: routes are found only under the scan root's own app/.
    const dir = monorepo({ "package.json": APP_PKG(), "tsconfig.json": TSCONFIG, "app/api/chat/route.ts": ROUTE(`import { answer } from "@acme/llm";`, "answer") });
    const r = scan(dir, DATE);
    const pc = r.inventory.paid_calls.find((p) => p.location.file === "packages/llm/src/index.ts");
    assert.ok(pc, json(r.inventory.paid_calls));
    assert.equal(pc.reached_from.length, 1);
  });

  test("a helper that throws \"Not authorized\" before the call into a workspace package makes the finding needs-review, not confirmed", () => {
    const dir = monorepo({
      "apps/web/lib/access.ts": `export async function assertAccess(id: string) {\n  const ok = await (globalThis as any).isMember(id);\n  if (!ok) throw new Error("Not authorized to access this workspace");\n}\n`,
      "apps/web/app/actions.ts": `"use server";\nimport { answer } from "@acme/llm";\nimport { assertAccess } from "@/lib/access";\nexport async function ask(id: string, p: string) {\n  await assertAccess(id);\n  return answer(p);\n}\n`,
    });
    const r = scan(join(dir, "apps/web"), DATE);
    const f = r.findings.find((x) => x.rule === "BK001" && x.entry?.route === "server function ask");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review");
    assert.ok(r.review_items.some((it) => it.function === "assertAccess"), JSON.stringify(r.review_items));
  });

  test("React cache(fn) is followed into fn: a cached sign-in helper that throws \"User not found\" is a review item", () => {
    const dir = monorepo({
      "apps/web/lib/user.ts": `import { cache } from "react";\nasync function load() {\n  const u = await (globalThis as any).findUser();\n  if (!u) throw new Error("User not found");\n  return u;\n}\nexport const getCurrentUser = cache(load);\n`,
      "apps/web/app/actions.ts": `"use server";\nimport { answer } from "@acme/llm";\nimport { getCurrentUser } from "@/lib/user";\nexport async function ask(p: string) {\n  await getCurrentUser();\n  return answer(p);\n}\n`,
    });
    const r = scan(join(dir, "apps/web"), DATE);
    const f = r.findings.find((x) => x.rule === "BK001" && x.entry?.route === "server function ask");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review");
    assert.ok(r.review_items.some((it) => it.ref === "lib/user.ts#load"), JSON.stringify(r.review_items)); // named after the function cache() wraps
  });

  test("npm and yarn workspaces (package.json \"workspaces\") are found too", () => {
    const dir = monorepo({ "pnpm-workspace.yaml": null, "package.json": json({ name: "repo", private: true, workspaces: { packages: ["apps/*", "packages/*"] } }) });
    const r = scan(join(dir, "apps/web"), DATE);
    assert.equal(r.inventory.paid_calls.length, 1);
    assert.equal(r.inventory.paid_calls[0].reached_from.length, 1);
  });
});

// ---------- 2. who pays ----------

const PKG = json({ name: "fixture", dependencies: { next: "16.5.1", openai: "6.9.0", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0" } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const DB = `export const db: any = {};
`;
const run = (files, cfg) => scan(writeProject({ "package.json": PKG, "tsconfig.json": TSCONFIG, "lib/auth.ts": AUTH, "lib/db.ts": DB, ...(cfg ? { ".bankrupt.json": json(cfg) } : {}), ...files }), DATE);
const signedIn = (body) => `import OpenAI from "openai";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
${body}
}
`;
const sdkCall = (key) => `  const body = await req.json();
  const client = new OpenAI({ apiKey: ${key} });
  const r = await client.chat.completions.create({ model: "gpt-6-luna", messages: [], max_tokens: 300 });
  return Response.json(r);`;

describe("2. who pays", () => {
  test("a key from the request body, with no fallback to the owner's key: not the owner's cost, no finding", () => {
    const r = run({ "app/api/chat/route.ts": signedIn(sdkCall("body.apiKey")) });
    assert.equal(r.findings.length, 0, brief(r));
    assert.equal(r.stats.paid_calls, 0);
    const s = r.skipped.find((x) => x.kind === "user-key");
    assert.ok(s, json(r.skipped));
    assert.equal(s.file, "app/api/chat/route.ts");
    assert.match(s.detail, /API key comes from the request/);
  });

  test("a key from a request header, through an AI SDK provider factory: not the owner's cost", () => {
    const r = run({ "app/api/chat/route.ts": signedIn(`  const p = createOpenAI({ apiKey: req.headers.get("x-api-key") ?? undefined });
  const { text } = await generateText({ model: p("gpt-6-luna"), prompt: "x" });
  return Response.json(text);`) });
    assert.equal(r.findings.length, 0, brief(r));
    assert.ok(r.skipped.some((x) => x.kind === "user-key"));
  });

  test("a user's key that falls back to the owner's key: the owner pays, the findings stand", () => {
    const r = run({ "app/api/chat/route.ts": signedIn(sdkCall("body.apiKey ?? process.env.OPENAI_API_KEY")) });
    assert.ok(r.findings.some((f) => f.rule === "BK002" && f.tier === "confirmed"), brief(r));
    assert.ok(!r.skipped.some((x) => x.kind === "user-key"));
  });

  test("no key given, or a key from the environment: the owner pays", () => {
    for (const ctor of ["new OpenAI()", "new OpenAI({ apiKey: process.env.OPENAI_API_KEY })"]) {
      const r = run({ "app/api/chat/route.ts": signedIn(sdkCall("x").replace("new OpenAI({ apiKey: x })", ctor)) });
      assert.ok(r.findings.some((f) => f.rule === "BK002" && f.tier === "confirmed"), `${ctor}\n${brief(r)}`);
    }
  });

  test("a key passed into a client helper is followed to its callers", () => {
    const helper = `import OpenAI from "openai";
export const clientFor = (key: string) => new OpenAI({ apiKey: key });
`;
    const route = (arg) => `import { clientFor } from "@/lib/client";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const body = await req.json();
  const r = await clientFor(${arg}).chat.completions.create({ model: "gpt-6-luna", messages: [], max_tokens: 300 });
  return Response.json(r);
}
`;
    const user = run({ "lib/client.ts": helper, "app/api/chat/route.ts": route("body.key") });
    assert.equal(user.findings.length, 0, brief(user));
    const owner = run({ "lib/client.ts": helper, "app/api/chat/route.ts": route("process.env.OPENAI_API_KEY!") });
    assert.ok(owner.findings.some((f) => f.rule === "BK002" && f.tier === "confirmed"), brief(owner));
  });

  test("a key read from a user's saved settings: a who-pays review item, decided by user_pays or not_guards", () => {
    const files = { "app/api/chat/route.ts": signedIn(`  const settings = await db.userSettings.findFirst({ where: { userId: session.user.id } });
  const client = new OpenAI({ apiKey: settings.openaiKey });
  const r = await client.chat.completions.create({ model: "gpt-6-luna", messages: [], max_tokens: 300 });
  return Response.json(r);`) };
    const r = run(files);
    const f = r.findings.find((x) => x.rule === "BK002");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review");
    const it = r.review_items.find((x) => /who pays/.test(x.function));
    assert.ok(it, json(r.review_items));
    assert.equal(it.ref, "payer:app/api/chat/route.ts:11"); // its own ref: the line can hold another question too
    assert.equal(run(files, { user_pays: [{ ref: "app/api/chat/route.ts:11", reason: "old form" }] }).findings.length, 0, "the line still names it");
    assert.match(it.look_at[0].what, /user_pays/);
    assert.match(toReview(r), /who pays/);
    assert.notEqual(r.cost.verdict, "HIGH RISK");

    const paid = run(files, { user_pays: [{ ref: it.ref, reason: "each user stores their own OpenAI key" }] });
    assert.equal(paid.findings.length, 0, brief(paid));
    assert.ok(paid.accepted.some((a) => a.rule === "BK002" && /paid with the user's own API key: each user stores their own OpenAI key/.test(a.reason)), json(paid.accepted));
    assert.equal(paid.coverage.user_pays, 1);
    assert.ok(!paid.skipped.some((x) => x.kind === "config-error"), json(paid.skipped));

    const owner = run(files, { not_guards: [{ ref: it.ref, reason: "the settings hold the owner's key" }] });
    assert.ok(owner.findings.some((x) => x.rule === "BK002" && x.tier === "confirmed"), brief(owner));
  });

  test("a user_pays entry that matches nothing is reported as a config problem", () => {
    const r = run({ "app/api/chat/route.ts": signedIn(sdkCall("process.env.K")) }, { user_pays: [{ ref: "app/api/chat/route.ts:99", reason: "x" }] });
    assert.ok(r.skipped.some((x) => x.kind === "config-error" && /user_pays\[0\]/.test(x.detail)), json(r.skipped));
  });
});

// ---------- 3. rate-limit keys the scanner cannot place ----------

const LIMIT = `import { Ratelimit } from "@upstash/ratelimit";
const rl = new Ratelimit({ limiter: Ratelimit.slidingWindow(10, "60 s") } as any);
`;
const limited = (key, pre = "") => `${LIMIT}import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
${pre}
  const { success } = await rl.limit(${key});
  if (!success) return new Response("slow", { status: 429 });
  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: "x", maxOutputTokens: 300 });
  return Response.json(text);
}
`;

describe("3. rate-limit keys", () => {
  test("an IP read from a header through a variable and a conditional is an IP key: BK002 one level lower", () => {
    const r = run({ "app/api/chat/route.ts": limited("`ai:${ip}`", `  const forwarded = req.headers.get("x-forwarded-for");
  const ip = forwarded ? forwarded.split(",")[0].trim() : "unknown";`) });
    const f = r.findings.find((x) => x.rule === "BK002");
    assert.ok(f, brief(r));
    assert.equal(f.limiter.key, "ip");
    assert.equal(f.severity, "High");
    assert.equal(f.tier, "confirmed");
  });

  test("a key the scanner cannot place is a review item, never a per-user guard", () => {
    const r = run({ "app/api/chat/route.ts": limited("key", `  const key = await (globalThis as any).makeKey(req);`) });
    const f = r.findings.find((x) => x.rule === "BK002");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review");
    assert.equal(f.limiter.key, "unknown");
    assert.ok(r.review_items.some((it) => /rate limit/.test(it.function)), json(r.review_items));
    assert.equal(r.cost.verdict, "INCOMPLETE");
  });

  test("a key from the signed-in user, through a variable, is a per-user guard", () => {
    const r = run({ "app/api/chat/route.ts": limited("id", "  const id = session.user.id;") });
    assert.ok(!r.findings.some((x) => x.rule === "BK002"), brief(r));
  });
});
