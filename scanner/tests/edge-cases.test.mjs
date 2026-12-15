// Edge cases beyond the corpus: loop bounds, SDK step limits, guard placement and
// effectiveness, proxy coverage, Express ordering, output caps, and what is skipped.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scan, writeProject } from "./helpers.mjs";

// Line of the first line in `text` containing `// #name` (1-based).
function lineOf(text, name) {
  const i = text.split("\n").findIndex((l) => l.includes(`// #${name}`));
  if (i < 0) throw new Error(`marker #${name} not found`);
  return i + 1;
}
const brief = (r, rule) =>
  r.findings
    .filter((f) => !rule || f.rule === rule)
    .map((f) => `${f.rule} ${f.location.file}:${f.location.line}`)
    .sort();
const one = (r, rule, file, line) => {
  const f = r.findings.filter((x) => x.rule === rule && x.location.file === file && x.location.line === line);
  assert.equal(f.length, 1, `expected one ${rule} at ${file}:${line}, found:\n${brief(r).join("\n")}`);
  return f[0];
};

const NEXT_PKG = JSON.stringify({
  name: "fixture",
  dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "@upstash/ratelimit": "2.2.4" },
});
const NEXT_TSCONFIG = JSON.stringify({
  compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, jsx: "preserve", paths: { "@/*": ["./*"] } },
});

describe("BK003: loop bounds", () => {
  const loops = `import OpenAI from "openai";
const openai = new OpenAI();
const MAX = 5;
const ask = (input: string) => openai.responses.create({ model: "gpt-6-luna", input, max_output_tokens: 100 });

export async function preIncrementExit() {
  let turns = 0;
  for (;;) { // #preIncrementExit
    if (++turns > MAX) throw new Error("too many turns");
    const r = await ask("x");
    if (r.output_text === "done") return;
  }
}
export async function checkAfterCall() {
  let n = 0;
  while (true) { // #checkAfterCall
    await ask("x");
    n += 1;
    if (n >= MAX) break;
  }
}
export async function doWhileFlag() {
  let ok = false;
  do { // #doWhileFlag
    const r = await ask("x");
    ok = r.output_text === "ok";
  } while (!ok);
}
export async function forOf(items: string[]) {
  for (const item of items) await ask(item); // #forOf
}
export async function deadline() {
  const end = Date.now() + 30_000;
  while (Date.now() < end) await ask("x"); // #deadline
}
export async function neverIncremented() {
  let i = 0;
  while (i < MAX) await ask("x"); // #neverIncremented
}
export async function counterReset() {
  let i = 0;
  while (i < MAX) { // #counterReset
    const r = await ask("x");
    i++;
    if (r.output_text === "again") i = 0;
  }
}
export async function breakOnModel() {
  while (true) { // #breakOnModel
    const r = await ask("x");
    if (r.output_text === "stop") break;
  }
}
export async function viaHelper() {
  let done = false;
  while (!done) { // #viaHelper
    done = await helper(); // #viaHelperCall
  }
}
async function helper() {
  const r = await ask("x");
  return r.output_text === "done";
}
export async function countDown() {
  for (let left = MAX; left > 0; left--) await ask("x"); // #countDown
}
export async function lengthBound(list: string[]) {
  for (let i = 0; i < list.length; i++) await ask(list[i]); // #lengthBound
}
export async function recurse(): Promise<string> { // #recurse
  const r = await ask("x");
  return r.output_text === "more" ? recurse() : r.output_text;
}
export async function recurseBounded(depth = 0): Promise<string> { // #recurseBounded
  if (depth >= MAX) return "";
  const r = await ask("x");
  return r.output_text === "more" ? recurseBounded(depth + 1) : r.output_text;
}
export async function noPaidCall() {
  while (true) { // #noPaidCall
    if (Math.random() > 0.5) break;
  }
}
`;
  const r = scan(writeProject({ "lib/loops.ts": loops }));
  const L = (n) => lineOf(loops, n);

  test("unbounded loops around paid calls are BK003, Critical", () => {
    const expected = ["neverIncremented", "counterReset"].map((n) => `BK003 lib/loops.ts:${L(n)}`).sort();
    assert.deepEqual(brief(r, "BK003"), expected);
    for (const f of r.findings.filter((x) => x.rule === "BK003")) assert.equal(f.severity, "Critical");
  });

  // Since BK004: a loop or self-call that sends the very same request again until the answer
  // passes a test is a retry after a billed answer, not BK003.
  test("unbounded loops that repeat the same request until the answer passes are BK004 (billed)", () => {
    const expected = ["doWhileFlag", "breakOnModel", "viaHelper"].map((n) => `BK004 lib/loops.ts:${L(n)}`);
    expected.push(`BK004 lib/loops.ts:${L("recurse") + 2}`); // at the self-call
    assert.deepEqual(brief(r, "BK004"), expected.sort());
    for (const f of r.findings.filter((x) => x.rule === "BK004")) assert.equal(f.retry, "billed");
  });

  test("a loop reached from no door is reported at confidence 'possible'", () => {
    assert.equal(one(r, "BK003", "lib/loops.ts", L("neverIncremented")).confidence, "possible");
  });

  test("calls inside the loop are listed, including calls to helpers that pay", () => {
    const f = one(r, "BK004", "lib/loops.ts", L("viaHelper"));
    assert.deepEqual(f.calls.map((c) => c.line), [L("viaHelperCall")]);
  });

  test("bounded loops are in the inventory with the reason they are bounded", () => {
    for (const n of ["preIncrementExit", "checkAfterCall", "forOf", "deadline", "countDown", "lengthBound"]) {
      const loop = r.inventory.loops.find((x) => x.location.line === L(n));
      assert.ok(loop, `${n} in inventory`);
      assert.equal(loop.bounded, true, n);
      assert.ok(loop.bound, `${n} says why it is bounded`);
    }
  });

  test("loops with no paid call inside are not reported or listed", () => {
    assert.ok(!r.inventory.loops.some((x) => x.location.line === L("noPaidCall")));
  });
});

describe("BK003: AI SDK step limits", () => {
  const agents = `import { generateText, ToolLoopAgent, hasToolCall, isStepCount, stepCountIs } from "ai";
import { WorkflowAgent } from "@ai-sdk/workflow";
import { openai } from "@ai-sdk/openai";

const model = openai("gpt-6-luna");

export const one = () => generateText({ model, prompt: "x", maxOutputTokens: 100 }); // #defaultOneStep
export const custom = () => generateText({ model, prompt: "x", maxOutputTokens: 100, stopWhen: hasToolCall("done") }); // #customStop
export const both = () =>
  generateText({ model, prompt: "x", maxOutputTokens: 100, stopWhen: [hasToolCall("done"), stepCountIs(5)] }); // #oldName

const looping = new ToolLoopAgent({ model, maxOutputTokens: 100, stopWhen: hasToolCall("done") }); // #toolLoopCustom
export const runLooping = () => looping.generate({ prompt: "x" }); // #runLooping

const flow = new WorkflowAgent({ model, maxOutputTokens: 100 }); // #workflow
export const streamFree = () => flow.stream({ messages: [] }); // #streamFree
export const streamCapped = () => flow.stream({ messages: [], stopWhen: isStepCount(10) }); // #streamCapped
export const generateDefault = () => flow.generate({ prompt: "x" }); // #generateDefault

const capped = new WorkflowAgent({ model, maxOutputTokens: 100, stopWhen: isStepCount(8) }); // #workflowCapped
export const streamCtorCapped = () => capped.stream({ messages: [] }); // #streamCtorCapped
`;
  const r = scan(writeProject({ "package.json": NEXT_PKG, "lib/agents.ts": agents }));
  const L = (n) => lineOf(agents, n);

  test("only the unbounded SDK loops are BK003", () => {
    assert.deepEqual(
      brief(r, "BK003"),
      [`BK003 lib/agents.ts:${L("customStop")}`, `BK003 lib/agents.ts:${L("toolLoopCustom")}`, `BK003 lib/agents.ts:${L("streamFree")}`].sort(),
    );
  });

  test("the agent loop finding lists the calls that run it", () => {
    const f = one(r, "BK003", "lib/agents.ts", L("toolLoopCustom"));
    assert.deepEqual(f.calls.map((c) => c.line), [L("runLooping")]);
  });

  test("SDK defaults are recorded as the bound", () => {
    const byLine = (n) => r.inventory.loops.find((x) => x.location.line === L(n));
    assert.match(byLine("defaultOneStep").bound, /default/i);
    assert.match(byLine("generateDefault").bound, /default/i);
    assert.match(byLine("oldName").bound, /stepCountIs/);
    assert.match(byLine("workflowCapped").bound, /isStepCount/);
  });
});

describe("guards: placement, effectiveness and keys (Next.js)", () => {
  const files = {
    "package.json": NEXT_PKG,
    "tsconfig.json": NEXT_TSCONFIG,
    "lib/auth.ts": `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`,
    "lib/ratelimit.ts": `import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
export const ratelimit = new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(10, "1 m") });
`,
    "lib/ai.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 300 }); // #paid
`,
    "lib/quota.ts": `import { db } from "./db";
export async function checkQuota(userId: string) {
  const used = await db.count(userId);
  if (used > 100) throw new Error("quota");
}
`,
    "lib/db.ts": `export const db = { count: async (_id: string) => 0 };
`,
    "lib/session.ts": `import { headers } from "next/headers";
import { auth } from "./auth";
export async function requireUser() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) throw new Error("Unauthorized");
  return session.user;
}
`,
    "auth.ts": `import NextAuth from "next-auth";
export const { handlers, auth } = NextAuth({ providers: [] });
`,
    "lib/auth-options.ts": `export const authOptions = { providers: [] };
`,
    "app/api/late-limit/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const out = await write(await req.text()); // #lateLimitCall
  const { success } = await ratelimit.limit(session.user.id);
  if (!success) return new Response("slow down", { status: 429 });
  return Response.json(out);
}
`,
    "app/api/unchecked-limit/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  await ratelimit.limit(session.user.id);
  return Response.json(await write(await req.text()));
}
`,
    "app/api/unchecked-auth/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  console.log("user", session?.user.id);
  return Response.json(await write(await req.text()));
}
`,
    "app/api/branch-auth/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  if (req.headers.get("x-admin")) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return new Response("no", { status: 401 });
  }
  return Response.json(await write(await req.text()));
}
`,
    "app/api/ip-limit/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const ip = req.headers.get("x-forwarded-for") ?? "anonymous";
  const { success } = await ratelimit.limit(ip); // #ipKey
  if (!success) return new Response("slow down", { status: 429 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/custom-quota/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { checkQuota } from "@/lib/quota";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  await checkQuota(session.user.id);
  return Response.json(await write(await req.text()));
}
`,
    "app/api/helper-throws/route.ts": `import { requireUser } from "@/lib/session";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const user = await requireUser();
  const { success } = await ratelimit.limit(\`write:\${user.id}\`);
  if (!success) return new Response("slow down", { status: 429 });
  return Response.json(await write(await req.text()));
}
`,
    "app/actions/redirecting.ts": `"use server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export async function draft(text: string) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect("/login");
  if (!(await ratelimit.limit(session.user.id)).success) return { error: "slow down" };
  return write(text);
}
`,
    "app/api/authjs/route.ts": `import { auth } from "@/auth";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return Response.json({ error: "sign in" }, { status: 401 });
  const { success } = await ratelimit.limit(session.user.id);
  if (!success) return Response.json({ error: "slow down" }, { status: 429 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/authjs-wrapped/route.ts": `import { auth } from "@/auth";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export const POST = auth(async function POST(req) {
  if (!req.auth) return Response.json({ error: "sign in" }, { status: 401 });
  const { success } = await ratelimit.limit(req.auth.user!.id!);
  if (!success) return Response.json({ error: "slow down" }, { status: 429 });
  return Response.json(await write(await req.text()));
});
`,
    "app/api/nextauth-v4/route.ts": `import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth-options";
import { ratelimit } from "@/lib/ratelimit";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  if (!session) return new Response("no", { status: 401 });
  const { success } = await ratelimit.limit(session.user.email);
  if (!success) return new Response("slow down", { status: 429 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/open/route.ts": `import { write } from "@/lib/ai";
export const POST = async (req: Request) => Response.json(await write(await req.text())); // #openEntry
`,
  };
  const r = scan(writeProject(files));
  const paid = lineOf(files["lib/ai.ts"], "paid");
  const forEntry = (rule, route) => r.findings.filter((f) => f.rule === rule && f.entry?.file === route);

  test("a rate limit checked after the paid call does not count", () => {
    const [f] = forEntry("BK002", "app/api/late-limit/route.ts");
    assert.ok(f);
    assert.equal(f.severity, "Critical");
    assert.equal(f.confidence, "traced");
    assert.deepEqual(f.location, { file: "lib/ai.ts", line: paid });
  });

  test("a rate limit whose result is never checked is reported at lower confidence", () => {
    const [f] = forEntry("BK002", "app/api/unchecked-limit/route.ts");
    assert.ok(f);
    assert.equal(f.confidence, "likely");
    assert.ok(f.notes.some((n) => /not checked/i.test(n)));
  });

  test("a session read but never checked is BK001 at lower confidence", () => {
    const [f] = forEntry("BK001", "app/api/unchecked-auth/route.ts");
    assert.ok(f);
    assert.equal(f.severity, "Critical");
    assert.equal(f.confidence, "likely");
    // BK001 is not confirmed, so BK002 is judged on its own (docs/scanner-pass3.md, change 1): no limit, nothing limit-like.
    assert.equal(forEntry("BK002", "app/api/unchecked-auth/route.ts")[0]?.tier, "confirmed");
  });

  test("a sign-in check inside a branch the call does not depend on does not count", () => {
    const [f] = forEntry("BK001", "app/api/branch-auth/route.ts");
    assert.ok(f);
    assert.equal(f.confidence, "traced");
  });

  test("a limit keyed by IP header is BK002 at High, with the limiter named", () => {
    const [f] = forEntry("BK002", "app/api/ip-limit/route.ts");
    assert.ok(f);
    assert.equal(f.severity, "High");
    assert.equal(f.limiter.line, lineOf(files["app/api/ip-limit/route.ts"], "ipKey"));
    assert.equal(f.limiter.key, "ip");
  });

  test("an unrecognised quota helper lowers confidence and says how to accept it", () => {
    const [f] = forEntry("BK002", "app/api/custom-quota/route.ts");
    assert.ok(f);
    assert.equal(f.confidence, "possible");
    assert.ok(f.notes.some((n) => /checkQuota/.test(n) && /\.bankrupt\.json/.test(n)));
  });

  test("guards inside helpers, redirect(), Auth.js v5 (both forms) and v4 all count", () => {
    for (const route of [
      "app/api/helper-throws/route.ts",
      "app/actions/redirecting.ts",
      "app/api/authjs/route.ts",
      "app/api/authjs-wrapped/route.ts",
      "app/api/nextauth-v4/route.ts",
    ]) {
      assert.deepEqual(r.findings.filter((f) => f.entry?.file === route).map((f) => f.rule), [], route);
    }
  });

  test("an open route is BK001 only; BK002 is folded into it", () => {
    assert.equal(forEntry("BK001", "app/api/open/route.ts").length, 1);
    assert.deepEqual(forEntry("BK002", "app/api/open/route.ts"), []);
    assert.equal(forEntry("BK001", "app/api/open/route.ts")[0].entry.line, lineOf(files["app/api/open/route.ts"], "openEntry"));
  });

  test("one BK005-free paid call reached from many doors is listed once in the inventory", () => {
    const calls = r.inventory.paid_calls.filter((c) => c.location.file === "lib/ai.ts");
    assert.equal(calls.length, 1);
    assert.ok(calls[0].reached_from.length >= 10);
  });
});

describe("proxy.ts coverage", () => {
  const base = {
    "package.json": NEXT_PKG,
    "tsconfig.json": NEXT_TSCONFIG,
    "lib/ai.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 300 });
`,
    "app/api/private/route.ts": `import { write } from "@/lib/ai";
export async function POST(req: Request) {
  return Response.json(await write(await req.text()));
}
`,
    "app/api/open/route.ts": `import { write } from "@/lib/ai";
export async function POST(req: Request) {
  return Response.json(await write(await req.text()));
}
`,
  };

  test("routes the proxy protects get BK001 'possible' plus BK002; the others get BK001 'traced'", () => {
    const r = scan(
      writeProject({
        ...base,
        "proxy.ts": `import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
const isPrivate = createRouteMatcher(["/api/private(.*)"]);
export default clerkMiddleware(async (auth, req) => {
  if (isPrivate(req)) await auth.protect(); // #protect
});
export const config = { matcher: ["/((?!_next|.*\\\\..*).*)", "/(api|trpc)(.*)"] };
`,
      }),
    );
    const bk = (rule, file) => r.findings.filter((f) => f.rule === rule && f.entry?.file === file);
    assert.equal(bk("BK001", "app/api/private/route.ts")[0]?.confidence, "possible");
    assert.equal(bk("BK001", "app/api/private/route.ts")[0]?.proxy_guard.file, "proxy.ts");
    assert.equal(bk("BK002", "app/api/private/route.ts")[0]?.severity, "Critical");
    assert.equal(bk("BK001", "app/api/open/route.ts")[0]?.confidence, "traced");
    assert.deepEqual(bk("BK002", "app/api/open/route.ts"), []);
  });

  test("a proxy whose matcher does not reach the route gives it no credit", () => {
    const r = scan(
      writeProject({
        ...base,
        "middleware.ts": `import { clerkMiddleware } from "@clerk/nextjs/server";
export default clerkMiddleware(async (auth) => {
  await auth.protect();
});
export const config = { matcher: ["/dashboard/:path*"] };
`,
      }),
    );
    const f = r.findings.find((x) => x.rule === "BK001" && x.entry?.file === "app/api/private/route.ts");
    assert.equal(f?.confidence, "traced");
  });
});

describe("guards: Express ordering, mounting and libraries", () => {
  const files = {
    "package.json": JSON.stringify({ name: "api", type: "module", dependencies: { express: "5.3.0", openai: "7.73.0" } }),
    "src/lib/openai.ts": `import OpenAI from "openai";
export const openai = new OpenAI();
export const ask = (input: string) => openai.responses.create({ model: "gpt-6-luna", input, max_output_tokens: 200 }); // #paid
`,
    "src/middleware/firebase.ts": `import type { NextFunction, Request, Response } from "express";
import { getAuth } from "firebase-admin/auth";
export async function requireFirebaseUser(req: Request, res: Response, next: NextFunction) {
  const token = (req.headers.authorization ?? "").replace("Bearer ", "");
  try {
    const decoded = await getAuth().verifyIdToken(token);
    (req as any).uid = decoded.uid;
    next();
  } catch {
    res.status(401).end();
  }
}
`,
    "src/middleware/swallow.ts": `import type { NextFunction, Request, Response } from "express";
import { jwtVerify } from "jose";
const key = new TextEncoder().encode(process.env.SECRET);
export async function softAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    await jwtVerify(String(req.headers.authorization), key);
  } catch {}
  next();
}
`,
    "src/middleware/limits.ts": `import { RateLimiterMemory } from "rate-limiter-flexible";
import type { NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
const limiter = new RateLimiterMemory({ points: 10, duration: 60 });
export async function perUid(req: Request, res: Response, next: NextFunction) {
  try {
    await limiter.consume((req as any).uid);
    next();
  } catch {
    res.status(429).end();
  }
}
export const byUser = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: (req) => (req as any).user.id });
`,
    "src/routes/ordered.ts": `import { Router } from "express";
import jwt from "jsonwebtoken";
import { ask } from "../lib/openai.js";
import { byUser } from "../middleware/limits.js";
export const ordered = Router();
ordered.post("/before", async (req, res) => { // #before
  res.json(await ask(req.body.q));
});
ordered.use((req, _res, next) => {
  (req as any).user = jwt.verify(String(req.headers.authorization), process.env.SECRET!);
  next();
});
ordered.use(byUser);
ordered.post("/after", async (req, res) => { // #after
  res.json(await ask(req.body.q));
});
`,
    "src/routes/fire.ts": `import { Router } from "express";
import { ask } from "../lib/openai.js";
import { requireFirebaseUser } from "../middleware/firebase.js";
import { perUid } from "../middleware/limits.js";
export const fire = Router();
fire.post("/go", requireFirebaseUser, perUid, async (req, res) => { // #fire
  res.json(await ask(req.body.q));
});
`,
    "src/routes/soft.ts": `import { Router } from "express";
import { ask } from "../lib/openai.js";
import { softAuth } from "../middleware/swallow.js";
export const soft = Router();
soft.post("/go", softAuth, async (req, res) => { // #soft
  res.json(await ask(req.body.q));
});
`,
    "src/routes/passport.ts": `import { Router } from "express";
import passport from "passport";
import { ask } from "../lib/openai.js";
import { byUser } from "../middleware/limits.js";
export const pass = Router();
pass.post("/go", passport.authenticate("jwt", { session: false }), byUser, async (req, res) => { // #passport
  res.json(await ask(req.body.q));
});
`,
    "src/routes/orphan.ts": `import { Router } from "express";
import { ask } from "../lib/openai.js";
export const orphan = Router();
orphan.post("/lost", async (req, res) => { // #orphan
  res.json(await ask(req.body.q));
});
`,
    "src/app.ts": `import express from "express";
import { ordered } from "./routes/ordered.js";
import { fire } from "./routes/fire.js";
import { soft } from "./routes/soft.js";
import { pass } from "./routes/passport.js";
export const app = express();
app.use(express.json());
app.use("/ordered", ordered);
app.use("/fire", fire);
app.use("/soft", soft);
app.use("/pass", pass);
`,
  };
  const r = scan(writeProject(files));
  const L = (f, n) => lineOf(files[f], n);
  const at = (file, line) => r.findings.filter((f) => f.entry?.file === file && f.entry?.line === line).map((f) => f.rule).sort();

  test("middleware registered after a route does not guard it", () => {
    assert.deepEqual(at("src/routes/ordered.ts", L("src/routes/ordered.ts", "before")), ["BK001"]);
    assert.deepEqual(at("src/routes/ordered.ts", L("src/routes/ordered.ts", "after")), []);
  });

  test("Firebase verifyIdToken middleware and rate-limiter-flexible by uid guard the path", () => {
    assert.deepEqual(at("src/routes/fire.ts", L("src/routes/fire.ts", "fire")), []);
  });

  test("a sign-in check whose error is swallowed is not a guard", () => {
    assert.deepEqual(at("src/routes/soft.ts", L("src/routes/soft.ts", "soft")), ["BK001"]);
  });

  test("passport.authenticate and a user-keyed express-rate-limit guard the path", () => {
    assert.deepEqual(at("src/routes/passport.ts", L("src/routes/passport.ts", "passport")), []);
  });

  test("a route on a router that is never mounted is reported at lower confidence", () => {
    const f = r.findings.find((x) => x.entry?.file === "src/routes/orphan.ts");
    assert.equal(f?.rule, "BK001");
    assert.equal(f?.confidence, "likely");
    assert.ok(f.notes.some((n) => /not mounted/i.test(n)));
  });

  test("Express doors carry their full route", () => {
    const e = r.inventory.entries.find((x) => x.location.file === "src/routes/fire.ts");
    assert.equal(e.route, "POST /fire/go");
  });
});

describe("BK005: output caps", () => {
  const files = {
    "package.json": JSON.stringify({ name: "caps", dependencies: { "@anthropic-ai/sdk": "1.20.0", openai: "7.73.0", ai: "7.1.4" } }),
    "src/caps.ts": `import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { generateText } from "ai";

const anthropic = new Anthropic();
const openai = new OpenAI();
const BIG = 64_000;
const base = { model: "gpt-6-luna" };

export const nearMax = () =>
  anthropic.messages.create({ model: "claude-sonnet-5-5", max_tokens: BIG, messages: [] }); // #nearMax
export const fromEnv = () =>
  anthropic.messages.create({ model: "claude-sonnet-5-5", max_tokens: Number(process.env.MAX), messages: [] }); // #fromEnv
export const unknownModelCapped = () => openai.responses.create({ model: "gpt-9-imaginary", input: "x", max_output_tokens: 100_000 }); // #unknownCapped
export const unknownModelOpen = () => openai.responses.create({ model: "gpt-9-imaginary", input: "x" }); // #unknownOpen
export const embedding = () => openai.embeddings.create({ model: "text-embedding-3-small", input: "x" }); // #embedding
export const spreadKnown = () => openai.responses.create({ ...base, input: "x", max_output_tokens: 500 }); // #spreadKnown
export const spreadUnknown = (opts: any) => openai.responses.create({ ...opts, model: "gpt-6-luna", input: "x" }); // #spreadUnknown
export const gateway = () => generateText({ model: "anthropic/claude-sonnet-5.5", prompt: "x", maxOutputTokens: 120_000 }); // #gateway
export const userModel = (m: string) => openai.responses.create({ model: m, input: "x" }); // #userModel
export const chatOld = () => openai.chat.completions.create({ model: "gpt-6-luna", messages: [], max_tokens: 64 }); // #chatOld
`,
    "src/legacy.js": `const Anthropic = require("@anthropic-ai/sdk");
const client = new Anthropic();
exports.noMax = () => client.messages.create({ model: "claude-haiku-5-5", messages: [] }); // #noMax
`,
  };
  const r = scan(writeProject(files));
  const L = (n) => lineOf(files["src/caps.ts"], n);

  test("BK005 fires for caps near the model maximum and for missing caps", () => {
    assert.deepEqual(
      brief(r, "BK005"),
      ["nearMax", "fromEnv", "unknownOpen", "spreadUnknown", "gateway", "userModel"].map((n) => `BK005 src/caps.ts:${L(n)}`).sort(),
    );
  });

  test("the cap finding names the model, its maximum and the cap line", () => {
    const f = one(r, "BK005", "src/caps.ts", L("nearMax"));
    assert.equal(f.severity, "Low"); // no door reaches it, so no confirmed BK001 or BK002 (realism pass, item 6)
    assert.equal(f.model.id, "claude-sonnet-5-5");
    assert.equal(f.model.max_output_tokens, 128000);
    assert.equal(f.cap.value, 64000);
    assert.equal(f.cap.line, L("nearMax"));
  });

  test("gateway model strings resolve to the model table", () => {
    assert.equal(one(r, "BK005", "src/caps.ts", L("gateway")).model.id, "claude-sonnet-5-5");
  });

  test("a model chosen at run time is reported with no model", () => {
    assert.equal(one(r, "BK005", "src/caps.ts", L("userModel")).model, null);
  });

  test("what could not be judged is listed as skipped", () => {
    const kinds = (line) => r.skipped.filter((s) => s.file === "src/caps.ts" && s.line === line).map((s) => s.kind);
    assert.deepEqual(kinds(L("fromEnv")), []); // a run-time cap is a needs-review finding now, not a skip
    assert.equal(one(r, "BK005", "src/caps.ts", L("fromEnv")).tier, "needs-review");
    assert.deepEqual(kinds(L("unknownCapped")), ["model-not-in-table"]);
  });

  test("the spread config with an unknown part is still a finding: no cap is visible and the model is known", () => {
    assert.equal(one(r, "BK005", "src/caps.ts", L("spreadUnknown")).confidence, "possible");
  });
});

describe("skipped: what the scanner could not read", () => {
  const big = "export const filler = [\n" + "  1,\n".repeat(2000) + "];\n";
  const files = {
    "package.json": JSON.stringify({ name: "skips" }),
    "src/main.ts": `import { helper } from "./missing";
export async function load(name: string) {
  const mod = await import(name); // #dyn
  return mod.default(helper);
}
`,
    "src/broken.ts": "export function oops( {\n",
    "src/big.ts": big,
    "worker/job.py": "print('hello')\n",
    "README.md": "# not code\n",
  };
  const r = scan(writeProject(files), { maxFileBytes: 4000 });

  test("each kind of gap is reported with its file", () => {
    const got = r.skipped.map((s) => `${s.kind} ${s.file ?? ""}`).sort();
    for (const want of [
      "unresolved-import src/main.ts",
      "dynamic-import src/main.ts",
      "parse-error src/broken.ts",
      "file-too-large src/big.ts",
      "unsupported-file worker/job.py",
    ]) {
      assert.ok(got.includes(want), `${want} missing from:\n${got.join("\n")}`);
    }
    assert.ok(!got.some((g) => g.includes("README.md")), "non-code files are not reported");
  });

  test("a file limit is reported, not silently applied", () => {
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/f${String(i).padStart(2, "0")}.ts`, `export const x${i} = ${i};\n`]));
    const r2 = scan(writeProject(many), { maxFiles: 5 });
    const lim = r2.skipped.filter((s) => s.kind === "file-limit-reached");
    assert.equal(lim.length, 1);
    assert.match(lim[0].detail, /7/);
    assert.equal(r2.stats.files, 5);
  });
});

describe("projects with nothing to find", () => {
  test("no paid calls gives no findings, and the text report says what was looked for", async () => {
    const dir = writeProject({
      "package.json": JSON.stringify({ name: "plain", dependencies: { express: "5.3.0" } }),
      "src/app.ts": `import express from "express";
export const app = express();
app.get("/", (_req, res) => res.send("hi"));
`,
    });
    const r = scan(dir);
    assert.deepEqual(r.findings, []);
    assert.equal(r.stats.paid_calls, 0);
    assert.equal(r.inventory.entries.length, 1);
    const { toText } = await import("../src/report.mjs");
    const text = toText(r);
    assert.match(text, /No paid calls found/);
    assert.match(text, /openai/);
  });

  test("doors named in .bankrupt.json are scanned like routes", () => {
    const r = scan(
      writeProject({
        ".bankrupt.json": JSON.stringify({ entries: [{ file: "jobs/nightly.ts", export: "run", kind: "job" }] }),
        "jobs/nightly.ts": `import OpenAI from "openai";
const openai = new OpenAI();
export async function run() {
  return openai.responses.create({ model: "gpt-6-luna", input: "digest", max_output_tokens: 300 });
}
`,
      }),
    );
    const e = r.inventory.entries.find((x) => x.location.file === "jobs/nightly.ts");
    assert.equal(e?.kind, "job");
    assert.equal(r.inventory.paid_calls[0].reached_from.length, 1);
  });
});

describe("text and JSON come from the same data (S14)", () => {
  test("every finding and skipped item in the JSON appears in the text", async () => {
    const dir = writeProject({
      "server.js": `const express = require("express");
const OpenAI = require("openai");
const app = express();
const openai = new OpenAI();
app.post("/ask", async (req, res) => res.json(await openai.responses.create({ model: "gpt-6-luna", input: req.body.q })));
`,
      "tool.py": "x = 1\n",
    });
    const r = scan(dir);
    const { toText, toJSON } = await import("../src/report.mjs");
    const text = toText(r, { explain: "all" });
    assert.deepEqual(JSON.parse(toJSON(r)), r);
    for (const f of r.findings) assert.ok(text.includes(`${f.location.file}:${f.location.line}`) && text.includes(f.rule));
    for (const s of r.skipped) assert.ok(text.includes(s.kind), s.kind);
  });
});
