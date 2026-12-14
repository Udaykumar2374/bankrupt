// Last scanner-only pass before the cost model (docs/tiers-phase2.md, section 5):
// the BK002 fold, review items grouped by root cause, guard-like exits that refuse the
// caller, factory wrappers and next-safe-action clients, pages rendering Server
// Components, and the rule gaps the third blind check found.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toText } from "../src/report.mjs";
import { scan, writeProject } from "./helpers.mjs";

function lineOf(text, name) {
  const i = text.split("\n").findIndex((l) => l.includes(`// #${name}`) || l.includes(`{/* #${name} */}`));
  if (i < 0) throw new Error(`marker #${name} not found`);
  return i + 1;
}
const brief = (r) => r.findings.map((f) => `${f.rule} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.file}` : ""}`).sort().join("\n");
const byEntry = (r, rule, file) => r.findings.filter((f) => f.rule === rule && f.entry?.file === file);
const reviewAt = (f) => f.review.map((x) => `${x.file}:${x.line}`);

const NEXT_PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0" } });
const NEXT_TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, jsx: "preserve", paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const AI = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 500 });
`;
const base = { "package.json": NEXT_PKG, "tsconfig.json": NEXT_TSCONFIG, "lib/auth.ts": AUTH, "lib/ai.ts": AI };
const SESSION = `const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });`;
const signedRoute = (imports, body) => `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
${imports}
export async function POST(req: Request) {
  ${SESSION}
  ${body}
  return Response.json(await write(await req.text()));
}
`;
const vendorRoute = `import { write } from "@/lib/ai";
import { withTeam } from "@acme/edge-auth";
export const POST = withTeam(async (req: Request) => Response.json(await write(await req.text())));
`;

// ---------- 1. BK002 is folded into BK001 only when BK001 is confirmed ----------

describe("BK002 fold", () => {
  const r = scan(writeProject({
    ...base,
    "app/api/open/route.ts": `import { write } from "@/lib/ai";
export async function POST(req: Request) { return Response.json(await write(await req.text())); }
`,
    "app/api/vendor/route.ts": vendorRoute,
  }));

  test("a confirmed BK001 still carries the missing rate limit: no separate BK002", () => {
    assert.equal(byEntry(r, "BK001", "app/api/open/route.ts")[0]?.tier, "confirmed", brief(r));
    assert.deepEqual(byEntry(r, "BK002", "app/api/open/route.ts"), [], brief(r));
  });

  test("when sign-in is only needs-review, BK002 is evaluated on its own", () => {
    assert.equal(byEntry(r, "BK001", "app/api/vendor/route.ts")[0]?.tier, "needs-review", brief(r));
    const [f] = byEntry(r, "BK002", "app/api/vendor/route.ts");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review");
  });
});

// ---------- 2. needs-review findings are grouped by root cause ----------

describe("review items grouped by root cause", () => {
  const files = {
    ...base,
    "lib/access.ts": `export async function checkAccess(req: Request) { return req.headers.get("x-team") === "a"; } // #checkAccess
`,
    "app/api/a/route.ts": vendorRoute,
    "app/api/b/route.ts": vendorRoute,
    "app/api/c/route.ts": vendorRoute,
    "app/api/d/route.ts": `import { write } from "@/lib/ai";
import { checkAccess } from "@/lib/access";
export async function POST(req: Request) {
  if (!(await checkAccess(req))) return new Response("no", { status: 403 });
  return Response.json(await write(await req.text()));
}
`,
  };
  files["app/api/e/route.ts"] = files["app/api/d/route.ts"];
  const r = scan(writeProject(files));
  const items = r.review_items ?? [];

  test("many findings behind one unreadable wrapper give one review item, with the routes behind it", () => {
    const w = items.find((x) => x.declare === "@acme/edge-auth#withTeam");
    assert.ok(w, JSON.stringify(items, null, 1));
    assert.equal(w.routes, 3);
    assert.match(w.what, /withTeam/);
  });

  test("many findings behind one helper give one review item naming that function", () => {
    const h = items.find((x) => x.declare === "lib/access.ts#checkAccess");
    assert.ok(h, JSON.stringify(items, null, 1));
    assert.equal(h.routes, 2);
    assert.equal(`${h.file}:${h.line}`, `lib/access.ts:${lineOf(files["lib/access.ts"], "checkAccess")}`);
  });

  test("every needs-review finding points at its items, and each item lists every finding behind it", () => {
    assert.equal(items.length, 2, JSON.stringify(items, null, 1));
    assert.equal(r.stats.review_items, 2);
    const ids = new Set(items.map((x) => x.id));
    for (const f of r.findings.filter((x) => x.tier === "needs-review")) {
      assert.ok(f.id, "finding has an id");
      for (const x of f.review) assert.ok(ids.has(x.item), JSON.stringify(x));
      for (const id of new Set(f.review.map((x) => x.item))) assert.ok(items.find((x) => x.id === id).findings.includes(f.id));
    }
    for (const it of items) {
      for (const fid of it.findings) assert.ok(r.findings.find((f) => f.id === fid).review.some((x) => x.item === it.id));
    }
  });

  test("the text report lists the review items with the number of routes behind each", () => {
    const text = toText(r);
    assert.match(text, /in 2 review items\)/);
    assert.match(text, /withTeam.*3 routes/);
  });

  test("one declaration in .bankrupt.json resolves every finding behind an item", () => {
    const declared = scan(writeProject({
      ...files,
      ".bankrupt.json": JSON.stringify({ guards: [
        { function: items.find((x) => x.declare?.includes("withTeam")).declare, type: "auth" },
        { function: items.find((x) => x.declare?.includes("checkAccess")).declare, type: "auth" },
      ] }),
    }));
    assert.deepEqual(declared.findings.filter((f) => f.rule === "BK001"), [], brief(declared));
    assert.deepEqual(declared.review_items, []);
    assert.equal(declared.findings.filter((f) => f.rule === "BK002" && f.tier === "confirmed").length, 5, brief(declared));
  });
});

// ---------- 3. only an exit that refuses the caller is guard-like ----------

describe("guard-like exits refuse the caller", () => {
  const files = {
    ...base,
    "lib/db.ts": `import { redirect } from "next/navigation";
export async function getDoc(id: string) { return id ? { id } : null; }
export async function validate(body: string) { return body.length > 0; }
export async function canUse(userId: string) { return userId !== "banned"; }
export async function hasDraft(userId: string) { return userId.length > 3; }
export async function isMember(userId: string) { return userId.startsWith("m"); }
export async function loadDoc(id: string) {
  const d = await getDoc(id);
  if (!d) throw new Error("Document not found");
  return d;
}
export async function spend(userId: string) {
  if (userId.length > 5) throw new Error("Usage limit reached");
}
export async function gateLogin(userId: string) {
  if (!userId) redirect("/sign-in");
}
`,
    "app/api/missing/route.ts": signedRoute(`import { getDoc } from "@/lib/db";`, `const doc = await getDoc("x");
  if (!doc) return new Response("missing", { status: 404 });`),
    "app/api/missingcall/route.ts": signedRoute(`import { notFound } from "next/navigation";
import { getDoc } from "@/lib/db";`, `const doc = await getDoc("x");
  if (!doc) notFound();`),
    "app/api/invalid/route.ts": signedRoute(`import { validate } from "@/lib/db";`, `if (!(await validate("x"))) return Response.json({ error: "bad input" }, { status: 400 });`),
    "app/api/draft/route.ts": signedRoute(`import { redirect } from "next/navigation";
import { hasDraft } from "@/lib/db";`, `if (!(await hasDraft(session.user.id))) redirect("/upload");`),
    "app/api/thrownmissing/route.ts": signedRoute(`import { loadDoc } from "@/lib/db";`, `await loadDoc("x");`),
    "app/api/forbidden/route.ts": signedRoute(`import { canUse } from "@/lib/db";`, `if (!(await canUse(session.user.id))) return new Response("no", { status: 403 }); // #canUse`),
    "app/api/signin/route.ts": signedRoute(`import { redirect } from "next/navigation";
import { isMember } from "@/lib/db";`, `if (!(await isMember(session.user.id))) redirect("/sign-in"); // #isMember`),
    "app/api/thrownlimit/route.ts": signedRoute(`import { spend } from "@/lib/db";`, `await spend(session.user.id); // #spend`),
  };
  const r = scan(writeProject(files));
  const bk002 = (name) => byEntry(r, "BK002", `app/api/${name}/route.ts`)[0];

  for (const name of ["missing", "missingcall", "invalid", "draft", "thrownmissing"]) {
    test(`a not-found or validation exit is never guard-like (${name})`, () => {
      const f = bk002(name);
      assert.equal(f?.tier, "confirmed", brief(r));
      assert.deepEqual(f.review, []);
    });
  }

  for (const [name, marker] of [["forbidden", "canUse"], ["signin", "isMember"], ["thrownlimit", "spend"]]) {
    test(`an exit that refuses the caller is guard-like (${name})`, () => {
      const f = bk002(name);
      assert.equal(f?.tier, "needs-review", brief(r));
      const file = `app/api/${name}/route.ts`;
      assert.deepEqual(reviewAt(f), [`${file}:${lineOf(files[file], marker)}`]);
    });
  }
});

// ---------- 4. factory wrappers and next-safe-action clients ----------

describe("wrappers built by factory functions", () => {
  const files = {
    ...base,
    "lib/middleware.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
type Handler = (req: Request) => Promise<Response>;
type Middleware = (req: Request) => Promise<Request | Response>;

function withMiddleware(handler: Handler, middleware?: Middleware, scope?: string): Handler {
  return async (req) => {
    try {
      let next = req;
      if (middleware) {
        const result = await middleware(req);
        if (result instanceof Response) return result;
        next = result;
      }
      return await handler(next);
    } catch (e) {
      return new Response(String(scope ?? e), { status: 500 });
    }
  };
}

async function authMiddleware(req: Request): Promise<Request | Response> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("Unauthorized", { status: 401 });
  return req;
}

export function withAuth(scope: string, handler: Handler): Handler;
export function withAuth(handler: Handler): Handler;
export function withAuth(scopeOrHandler: string | Handler, handler?: Handler): Handler {
  if (typeof scopeOrHandler === "string") return withMiddleware(handler!, authMiddleware, scopeOrHandler);
  return withMiddleware(scopeOrHandler, authMiddleware);
}

export function withError(handler: Handler): Handler {
  return withMiddleware(handler);
}
`,
    "app/api/scoped/route.ts": `import { write } from "@/lib/ai";
import { withAuth } from "@/lib/middleware";
export const POST = withAuth("chat", async (req) => Response.json(await write(await req.text())));
`,
    "app/api/plain/route.ts": `import { write } from "@/lib/ai";
import { withAuth } from "@/lib/middleware";
export const POST = withAuth(async (req) => Response.json(await write(await req.text())));
`,
    "app/api/errors/route.ts": `import { write } from "@/lib/ai";
import { withError } from "@/lib/middleware";
export const POST = withError(async (req) => Response.json(await write(await req.text())));
`,
  };
  const r = scan(writeProject(files));

  test("a wrapper that passes the handler to a factory with a sign-in middleware is a sign-in guard", () => {
    for (const name of ["scoped", "plain"]) {
      const file = `app/api/${name}/route.ts`;
      assert.deepEqual(byEntry(r, "BK001", file), [], brief(r));
      assert.equal(byEntry(r, "BK002", file)[0]?.tier, "confirmed", brief(r));
    }
  });

  test("a factory wrapper with no middleware leaves BK001 confirmed", () => {
    assert.equal(byEntry(r, "BK001", "app/api/errors/route.ts")[0]?.tier, "confirmed", brief(r));
  });
});

describe("next-safe-action clients", () => {
  const files = {
    ...base,
    "lib/safe-action.ts": `import { createSafeActionClient } from "next-safe-action";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
export const publicClient = createSafeActionClient();
const base = createSafeActionClient().use(async ({ next }) => next({ ctx: { requestId: "r" } }));
export const actionClient = base.use(async ({ next, ctx }) => { // #actionClient
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) throw new Error("Unauthorized");
  return next({ ctx: { ...ctx, userId: session.user.id } });
});
export const teamClient = base.use(async ({ next, ctx }) => {
  if (!(await isTeam(ctx.requestId))) throw new Error("Forbidden"); // #isTeam
  return next({ ctx });
});
async function isTeam(id: string) { return id === "t"; }
`,
    "app/actions.ts": `"use server";
import { z } from "zod";
import { actionClient, publicClient, teamClient } from "@/lib/safe-action";
import { write } from "@/lib/ai";
export const signedIn = actionClient.inputSchema(z.string()).action(async ({ parsedInput }) => write(parsedInput));
export const open = publicClient.action(async ({ parsedInput }) => write(String(parsedInput)));
export const team = teamClient.action(async ({ parsedInput }) => write(String(parsedInput)));
`,
  };
  const r = scan(writeProject(files));
  const of = (rule, name) => r.findings.filter((f) => f.rule === rule && f.entry?.route === `server function ${name}`);

  test("a sign-in check in the client's middleware chain guards every action built on it", () => {
    assert.deepEqual(of("BK001", "signedIn"), [], brief(r));
    assert.equal(of("BK002", "signedIn")[0]?.tier, "confirmed", brief(r));
  });

  test("a client with no middleware gives a confirmed BK001", () => {
    assert.equal(of("BK001", "open")[0]?.tier, "confirmed", brief(r));
  });

  test("an unknown refusing check in the chain is one review item naming the client", () => {
    const [f] = of("BK001", "team");
    assert.equal(f?.tier, "needs-review", brief(r));
    assert.deepEqual(reviewAt(f), [`lib/safe-action.ts:${lineOf(files["lib/safe-action.ts"], "isTeam")}`]);
    const item = r.review_items.find((x) => x.id === f.review[0].item);
    assert.equal(item.declare, "lib/safe-action.ts#teamClient");
  });
});

// ---------- 5. pages and layouts, and Server Components rendered as JSX ----------

describe("pages rendering Server Components", () => {
  const files = {
    ...base,
    "components/draft.tsx": `import { write } from "@/lib/ai";
export async function Draft({ topic }: { topic: string }) {
  const r = await write(topic);
  return <p>{r.text}</p>;
}
`,
    "components/widget.tsx": `"use client";
import { write } from "@/lib/ai";
export function Widget() {
  return <button onClick={() => write("x")}>go</button>;
}
`,
    "app/gen/page.tsx": `import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { Draft } from "@/components/draft";
export default async function Page() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect("/sign-in");
  return <Draft topic="x" />; {/* #genJsx */}
}
`,
    "app/open/layout.tsx": `import { Draft } from "@/components/draft";
export default function Layout({ children }: { children: React.ReactNode }) {
  return <div><Draft topic="y" />{children}</div>;
}
`,
    "app/widget/page.tsx": `import { Widget } from "@/components/widget";
export default function Page() { return <Widget />; }
`,
  };
  const r = scan(writeProject(files));

  test("a page that renders a Server Component reaches the paid call it makes", () => {
    assert.equal(r.coverage.linked, r.coverage.paid_calls);
    assert.deepEqual(byEntry(r, "BK001", "app/gen/page.tsx"), [], brief(r));
    const [f] = byEntry(r, "BK002", "app/gen/page.tsx");
    assert.equal(f?.tier, "confirmed", brief(r));
    assert.ok(f.path.some((p) => p.file === "app/gen/page.tsx" && p.line === lineOf(files["app/gen/page.tsx"], "genJsx")), JSON.stringify(f.path));
  });

  test("a layout is an entry point too", () => {
    assert.equal(byEntry(r, "BK001", "app/open/layout.tsx")[0]?.tier, "confirmed", brief(r));
  });

  test("a client component is not followed", () => {
    assert.deepEqual(r.findings.filter((f) => f.entry?.file === "app/widget/page.tsx"), [], brief(r));
  });
});

// ---------- 6. rule gaps ----------

describe("rule gaps", () => {
  const files = {
    ...base,
    "package.json": JSON.stringify({ name: "gaps", dependencies: { next: "16.5.1", ai: "4.3.0", "@ai-sdk/openai": "1.3.0", "@google/generative-ai": "0.24.1" } }),
    "lib/v4.ts": `import { streamText } from "ai";
import { openai } from "@ai-sdk/openai";
export const small = (p: string) => streamText({ model: openai("gpt-6-luna"), prompt: p, maxTokens: 500 }); // #small
export const huge = (p: string) => streamText({ model: openai("gpt-6-luna"), prompt: p, maxTokens: 128000 }); // #huge
`,
    "lib/gemini.ts": `import { GoogleGenerativeAI } from "@google/generative-ai";
const genAI = new GoogleGenerativeAI(process.env.GEMINI_KEY ?? "");
export async function chat(history: any[], msg: string) {
  const model = genAI.getGenerativeModel({ model: "gemini-4-neon" });
  const c = model.startChat({ history, generationConfig: { temperature: 0.2 } });
  return c.sendMessageStream(msg); // #uncapped
}
export async function once(prompt: string) {
  const model = genAI.getGenerativeModel({ model: "gemini-4-neon", generationConfig: { maxOutputTokens: 800 } });
  return model.generateContent(prompt); // #capped
}
`,
    "app/api/session/route.ts": `const BASE = "https://api.openai.com/v1";
export async function GET() {
  const r = await fetch(\`\${BASE}/realtime/sessions\`, { method: "POST", headers: { Authorization: \`Bearer \${process.env.OPENAI_API_KEY}\` }, body: "{}" }); // #mint
  return Response.json(await r.json());
}
`,
    "app/api/other/route.ts": `export async function GET() {
  const r = await fetch("https://example.com/status"); // #other
  return Response.json(await r.json());
}
`,
    "lib/crawl.ts": `import { write } from "@/lib/ai";
const MAX = 50;
export async function crawl(pages: string[][]) {
  const seen = new Set<string>();
  let i = 0;
  while (seen.size < MAX) { // #bounded
    const page = pages[i++] ?? [];
    page.forEach((id) => seen.add(id));
    await write(page.join(","));
  }
}
export async function forever() {
  const seen: string[] = [];
  while (seen.length < MAX) { // #unbounded
    await write("x");
    seen.push("x");
    seen.splice(0);
  }
}
`,
    "lib/bad.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const isBad = async (t: string) => generateText({ model: openai("gpt-6-luna"), prompt: t }); // #dead
`,
    "app/pdf/page.tsx": `export default async function Pdf() {
  const bad = false; // await isBad("x");
  return <p>{String(bad)}</p>;
}
`,
    "lib/orphan.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const orphan = async (t: string) => generateText({ model: openai("gpt-6-luna"), prompt: t }); // #orphan
`,
  };
  const r = scan(writeProject(files));
  const L = (f, n) => lineOf(files[f], n);
  const bk005 = (f, n) => r.findings.filter((x) => x.rule === "BK005" && x.location.file === f && x.location.line === L(f, n));

  test("AI SDK v3/v4 maxTokens is read as the output cap", () => {
    assert.deepEqual(bk005("lib/v4.ts", "small"), [], brief(r));
    assert.equal(bk005("lib/v4.ts", "huge").length, 1, brief(r));
  });

  test("the legacy @google/generative-ai SDK: calls found, cap read from the model and chat settings", () => {
    const calls = r.inventory.paid_calls.filter((p) => p.location.file === "lib/gemini.ts");
    assert.deepEqual(calls.map((p) => [p.service, p.location.line]), [["google-generative-ai", L("lib/gemini.ts", "uncapped")], ["google-generative-ai", L("lib/gemini.ts", "capped")]]);
    assert.equal(bk005("lib/gemini.ts", "uncapped").length, 1, brief(r));
    assert.deepEqual(bk005("lib/gemini.ts", "capped"), [], brief(r));
  });

  test("fetch to a provider's API host is a paid call; fetch elsewhere is not", () => {
    const mint = r.inventory.paid_calls.find((p) => p.location.file === "app/api/session/route.ts");
    assert.equal(mint?.service, "openai");
    assert.equal(mint.location.line, L("app/api/session/route.ts", "mint"));
    assert.equal(r.findings.find((f) => f.rule === "BK001" && f.location.file === "app/api/session/route.ts")?.tier, "confirmed", brief(r));
    assert.ok(!r.inventory.paid_calls.some((p) => p.location.file === "app/api/other/route.ts"));
  });

  test("a loop bounded by the size of a collection that only grows is bounded", () => {
    const at = (n) => r.inventory.loops.find((l) => l.location.file === "lib/crawl.ts" && l.location.line === L("lib/crawl.ts", n));
    assert.equal(at("bounded")?.bounded, true, JSON.stringify(r.inventory.loops));
    assert.equal(at("unbounded")?.bounded, false);
  });

  test("a paid call whose only caller is commented out is not reported", () => {
    assert.ok(!r.findings.some((f) => f.location.file === "lib/bad.ts"), brief(r));
    assert.ok(!r.inventory.paid_calls.some((p) => p.location.file === "lib/bad.ts"));
    assert.ok(r.skipped.some((s) => s.kind === "dead-code" && s.file === "lib/bad.ts"), JSON.stringify(r.skipped));
  });

  test("a paid call with no callers and no commented-out caller is still reported", () => {
    assert.equal(bk005("lib/orphan.ts", "orphan").length, 1, brief(r));
  });
});

// ---------- 7. grouping of unlinked callbacks, Promise.all and .catch() ----------

describe("grouping: callbacks handed to a function, Promise.all and .catch()", () => {
  const files = {
    ...base,
    "lib/handlers.ts": `export function createHandler(h: { kind: string; onCreate: (t: string) => Promise<unknown> }) { return h; } // #createHandler
`,
    "artifacts/a.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { createHandler } from "@/lib/handlers";
export const a = createHandler({ kind: "a", onCreate: async (t) => generateText({ model: openai("gpt-6-luna"), prompt: t }) });
`,
    "artifacts/b.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { createHandler } from "@/lib/handlers";
export const b = createHandler({ kind: "b", onCreate: async (t) => generateText({ model: openai("gpt-6-luna"), prompt: t }) });
`,
    "lib/bot.ts": `export async function checkBot(req: Request) { return { isBot: req.headers.has("x-bot") }; } // #checkBot
`,
    "app/api/chat/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
import { checkBot } from "@/lib/bot";
export async function POST(req: Request) {
  const [bot, session] = await Promise.all([checkBot(req).catch(() => null), auth.api.getSession({ headers: await headers() })]);
  if (bot?.isBot) return new Response("forbidden", { status: 403 });
  if (!session) return new Response("no", { status: 401 });
  return Response.json(await write(await req.text()));
}
`,
  };
  const r = scan(writeProject(files));

  test("unlinked paid calls in callbacks handed to the same function are one review item", () => {
    const it = r.review_items.find((x) => x.function === "createHandler");
    assert.ok(it, JSON.stringify(r.review_items, null, 1));
    assert.equal(it.findings.length, 2);
    assert.equal(it.declare, null);
  });

  test("Promise.all is not a possible guard; x().catch() is grouped under x", () => {
    const items = r.review_items.filter((x) => x.look_at.some((l) => l.file === "app/api/chat/route.ts"));
    assert.deepEqual(items.map((x) => x.declare), ["lib/bot.ts#checkBot"], JSON.stringify(r.review_items, null, 1));
  });
});

describe("grouping: paid calls no entry point reaches", () => {
  const files = {
    ...base,
    "providers/acme.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export class AcmeLLM { // #acme
  opts: Record<string, unknown> = {};
  chat(prompt: string) { return generateText({ model: openai("gpt-6-luna"), prompt, ...this.opts }); }
  stream(prompt: string) { return generateText({ model: openai("gpt-6-luna"), prompt, ...this.opts }); }
}
`,
    "jobs/nightly.ts": `import { write } from "@/lib/ai";
export async function nightly() { return write("x"); }
export async function weekly() { return write("y"); }
`,
  };
  const r = scan(writeProject(files));

  test("who can trigger an unlinked call is one item for its class; the cap questions stay apart", () => {
    const all = r.review_items.filter((x) => x.look_at.some((l) => l.file === "providers/acme.ts"));
    const items = all.filter((x) => x.function === "AcmeLLM");
    assert.equal(items.length, 1, JSON.stringify(r.review_items, null, 1));
    // A "reachable" decision on the class answers reachability, not what this.opts sets (audit S5).
    assert.ok(all.filter((x) => x !== items[0]).every((x) => x.look_at.every((l) => /output cap|settings/.test(l.what))), JSON.stringify(all, null, 1));
    assert.equal(items[0].function, "AcmeLLM");
    assert.equal(items[0].findings.length, 2);
    assert.equal(`${items[0].file}:${items[0].line}`, `providers/acme.ts:${lineOf(files["providers/acme.ts"], "acme")}`);
  });
});

describe("a synchronous check that refuses the caller is guard-like", () => {
  const files = {
    ...base,
    "lib/verify.ts": `export function verifySignature(body: string, sig: string) { return { valid: sig === body.length.toString() }; }
`,
    "app/api/hook/route.ts": `import { write } from "@/lib/ai";
import { verifySignature } from "@/lib/verify";
export async function POST(req: Request) {
  const body = await req.text();
  const check = verifySignature(body, req.headers.get("x-sig") ?? ""); // #verify
  if (!check.valid) return Response.json({ error: "Invalid signature" }, { status: 401 });
  return Response.json(await write(body));
}
`,
    "app/api/models/route.ts": `import { write } from "@/lib/ai";
const allowed = new Set(["a"]);
export async function POST(req: Request) {
  const body = await req.text();
  if (!allowed.has(body)) return Response.json({ error: "unknown model" }, { status: 400 });
  return Response.json(await write(body));
}
`,
  };
  const r = scan(writeProject(files));

  test("a signature check that returns 401 makes BK001 needs-review, pointing at the check", () => {
    const [f] = byEntry(r, "BK001", "app/api/hook/route.ts");
    assert.equal(f?.tier, "needs-review", brief(r));
    assert.deepEqual(reviewAt(f), [`app/api/hook/route.ts:${lineOf(files["app/api/hook/route.ts"], "verify")}`]);
  });

  test("a synchronous validation check is not", () => {
    assert.equal(byEntry(r, "BK001", "app/api/models/route.ts")[0]?.tier, "confirmed", brief(r));
  });
});

// ---------- 9. Express route middleware that refuses the caller ----------

describe("Express middleware with a check the rules do not know", () => {
  const app = (mw) => `import express from "express";
import OpenAI from "openai";
import { Keys } from "./keys";
const app = express();
const client = new OpenAI();
${mw}
app.post("/chat", [checkKey], async (req, res) => res.json(await client.responses.create({ model: "gpt-6-luna", input: req.body.q, max_output_tokens: 100 })));
app.listen(3000);
`;
  const pkg = JSON.stringify({ name: "ex", dependencies: { express: "5.1.0", openai: "6.9.0" } });
  const KEYS = `export const Keys = { find: async (k: string | undefined) => (k ? { id: k } : null) };\n`;
  const refusing = `async function checkKey(req, res, next) {
  const key = await Keys.find(req.header("Authorization")); // #find
  if (!key) return res.status(403).json({ error: "No valid api key" });
  next();
}`;
  const validating = `async function checkKey(req, res, next) {
  if (!req.body?.q) return res.status(400).json({ error: "q is required" });
  next();
}`;

  test("a middleware that refuses with 403 before next() makes BK001 needs-review, under one item naming it", () => {
    const r = scan(writeProject({ "package.json": pkg, "src/keys.ts": KEYS, "src/app.ts": app(refusing) }));
    const bk1 = r.findings.filter((f) => f.rule === "BK001");
    assert.equal(bk1.length, 1, brief(r));
    assert.equal(bk1[0].tier, "needs-review");
    assert.equal(r.review_items.length, 1, JSON.stringify(r.review_items));
    assert.equal(r.review_items[0].function, "checkKey");
    assert.equal(r.review_items[0].declare, "src/app.ts#checkKey");
  });

  test("declaring the middleware in .bankrupt.json resolves it", () => {
    const r = scan(writeProject({
      "package.json": pkg, "src/keys.ts": KEYS, "src/app.ts": app(refusing),
      ".bankrupt.json": JSON.stringify({ guards: [{ function: "src/app.ts#checkKey", type: "auth" }] }),
    }));
    assert.deepEqual(r.findings.filter((f) => f.rule === "BK001"), [], brief(r));
    assert.deepEqual(r.review_items, []);
  });

  test("a missing-token 401 in front of a known sign-in check is part of sign-in, not a review item", () => {
    const r = scan(writeProject({
      "package.json": JSON.stringify({ name: "ex", dependencies: { express: "5.1.0", openai: "6.9.0", "@supabase/supabase-js": "2.58.0" } }),
      "src/keys.ts": KEYS,
      "src/app.ts": app(`import { createClient } from "@supabase/supabase-js";
const supabase = createClient("https://x.supabase.co", "anon");
async function checkKey(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer /, "");
  if (!token) return res.status(401).json({ error: "Sign in first" });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: "Session expired" });
  next();
}`),
    }));
    assert.deepEqual(r.findings.filter((f) => f.rule === "BK001"), [], brief(r));
    const bk2 = r.findings.filter((f) => f.rule === "BK002");
    assert.equal(bk2.length, 1, brief(r));
    assert.equal(bk2[0].tier, "confirmed");
    assert.deepEqual(r.review_items, []);
  });

  test("a middleware that only validates input (400) is not a guard and not a review item", () => {
    const r = scan(writeProject({ "package.json": pkg, "src/keys.ts": KEYS, "src/app.ts": app(validating) }));
    const bk1 = r.findings.filter((f) => f.rule === "BK001");
    assert.equal(bk1.length, 1, brief(r));
    assert.equal(bk1[0].tier, "confirmed");
    assert.deepEqual(r.review_items, []);
  });
});

// ---------- 10. a refusing check on one branch of a wrapper ----------

describe("a wrapper that signs in two ways, one the rules do not know", () => {
  const session = (apiKeyBranch) => `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
class ApiError extends Error { constructor(public o: { code: string; message: string }) { super(o.message); } }
const db = { findFirst: async (k: string) => (k ? { id: k } : null) };
const toResponse = (e: unknown) => new Response("error", { status: 500 });
export const withSession = (handler: (a: { req: Request; session: unknown }) => Promise<Response>) =>
  async (req: Request) => {
    try {
      let session: unknown;
      const h = req.headers.get("Authorization");
      if (h) {
        const user = await db.findFirst(h);
        ${apiKeyBranch}
        session = { user };
      } else {
        session = await auth.api.getSession({ headers: await headers() });
        if (!session) throw new ApiError({ code: "unauthorized", message: "Login required." });
      }
      return await handler({ req, session });
    } catch (e) {
      return toResponse(e);
    }
  };
`;
  const files = (apiKeyBranch) => ({
    ...base,
    "lib/session.ts": session(apiKeyBranch),
    "app/api/chat/route.ts": `import { write } from "@/lib/ai";
import { withSession } from "@/lib/session";
export const POST = withSession(async ({ req }) => Response.json(await write(await req.text())));
`,
  });

  test("an API-key check that refuses on its branch makes BK001 needs-review, under the wrapper", () => {
    const r = scan(writeProject(files(`if (!user) throw new ApiError({ code: "unauthorized", message: "Invalid API key." });`)));
    const bk1 = r.findings.filter((f) => f.rule === "BK001");
    assert.equal(bk1.length, 1, brief(r));
    assert.equal(bk1[0].tier, "needs-review");
    assert.equal(r.review_items.length, 1, JSON.stringify(r.review_items));
    assert.equal(r.review_items[0].function, "withSession");
  });

  test("a branch that skips sign-in without refusing stays confirmed", () => {
    const r = scan(writeProject(files(`if (!user) throw new ApiError({ code: "bad_request", message: "Malformed key." });`)));
    const bk1 = r.findings.filter((f) => f.rule === "BK001");
    assert.equal(bk1.length, 1, brief(r));
    assert.equal(bk1[0].tier, "confirmed");
  });
});
