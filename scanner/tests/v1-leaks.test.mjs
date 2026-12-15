// The last v1 leak types and the reachability review: BK004 (app-level retries with no
// maximum), BK009 (a provider key or client in browser code), references listed for paid
// calls no entry point reaches, and review decisions the owner made ("decided_by": "user").
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toReview, toText } from "../src/report.mjs";
import { scan, writeProject } from "./helpers.mjs";

const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.severity} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.file}` : ""}`).join("\n");
const lineOf = (text, name) => text.split("\n").findIndex((l) => l.includes(`// #${name}`)) + 1;

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", openai: "6.9.0", "better-auth": "1.6.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, jsx: "preserve", paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const base = { "package.json": PKG, "tsconfig.json": TSCONFIG, "lib/auth.ts": AUTH };
const run = (files) => scan(writeProject({ ...base, ...files }), { date: "2026-12-12" });
// A signed-in route with no per-user limit that calls `fn` from lib/gen.ts: BK002 on its paid calls.
const ROUTE = (fn = "gen") => `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { ${fn} } from "@/lib/gen";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const { prompt } = await req.json();
  return Response.json(await ${fn}(prompt));
}
`;
const GEN_HEAD = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
`;
const app = (gen) => ({ "app/api/gen/route.ts": ROUTE(), "lib/gen.ts": GEN_HEAD + gen });
const CALL = `generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 400 })`;

// ---------- BK004 ----------

describe("BK004: app-level retries with no maximum", () => {
  test("a loop that retries the same request after an error: BK004, not BK003, priced per attempt but not unbounded", () => {
    const gen = `export async function gen(prompt: string) {
  while (true) { // #loop
    try {
      const { text } = await ${CALL}; // #call
      return text;
    } catch {
      await sleep(500);
    }
  }
}
`;
    const r = run(app(gen));
    const f = r.findings.find((x) => x.rule === "BK004");
    assert.ok(f, brief(r));
    assert.equal(f.location.line, lineOf(gen, "loop") + 3);
    assert.equal(f.severity, "High");
    assert.equal(f.retry, "error");
    assert.equal(f.tier, "confirmed");
    assert.deepEqual(f.calls.map((c) => c.line), [lineOf(gen, "call") + 3]);
    assert.ok(f.entry && f.entry.file === "app/api/gen/route.ts");
    assert.ok(!r.findings.some((x) => x.rule === "BK003"), brief(r));
    assert.equal(f.cost.unbounded, false);
    assert.ok(f.notes.some((n) => /failed call/.test(n)), JSON.stringify(f.notes));
    assert.match(toText(r), /BK004/);
  });

  test("a loop that asks again when it rejects the answer: BK004 billed, no upper limit on attempts", () => {
    const gen = `export async function gen(prompt: string) {
  for (;;) { // #loop
    const { text } = await ${CALL};
    if (text.trim().startsWith("{")) return JSON.parse(text);
  }
}
`;
    const r = run(app(gen));
    const f = r.findings.find((x) => x.rule === "BK004");
    assert.ok(f, brief(r));
    assert.equal(f.retry, "billed");
    assert.equal(f.cost.unbounded, true);
    assert.equal(f.cost.unit, "attempt");
    assert.equal(f.cost.ceiling, null);
    assert.match(f.cost.ceiling_why, /no maximum/);
    assert.match(toText(r), /Cost: no upper limit \(about \$[\d.]+ an hour at 1 attempt a second\)/);
    assert.match(toText(r, { explain: "all" }), /no upper limit on attempts/);
    assert.ok(!r.findings.some((x) => x.rule === "BK003"), brief(r));
  });

  test("a function that calls itself again on an error, with the same arguments: BK004 at the self-call", () => {
    const gen = `export async function gen(prompt: string): Promise<string> {
  try {
    const { text } = await ${CALL};
    return text;
  } catch (e) {
    return gen(prompt); // #self
  }
}
`;
    const r = run(app(gen));
    const f = r.findings.find((x) => x.rule === "BK004");
    assert.ok(f, brief(r));
    assert.equal(f.location.line, lineOf(gen, "self") + 3);
    assert.equal(f.retry, "error");
    assert.ok(!r.findings.some((x) => x.rule === "BK003"), brief(r));
  });

  test("a loop that sends something new each turn is an agent loop: BK003, not BK004", () => {
    const gen = `export async function gen(prompt: string) {
  const notes: string[] = [];
  while (true) {
    const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: prompt + notes.join("\\n"), maxOutputTokens: 400 });
    notes.push(text);
    if (text.includes("DONE")) return notes;
  }
}
`;
    const r = run(app(gen));
    assert.ok(r.findings.some((x) => x.rule === "BK003"), brief(r));
    assert.ok(!r.findings.some((x) => x.rule === "BK004"), brief(r));
  });

  test("bounded retries are not findings; a bounded retry after a billed answer multiplies the ceiling", () => {
    const once = `export async function gen(prompt: string) {
  const { text } = await ${CALL};
  return text;
}
`;
    const billed = `export async function gen(prompt: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { text } = await ${CALL};
    if (text.trim().startsWith("{")) return JSON.parse(text);
  }
  throw new Error("no valid answer");
}
`;
    const onError = `export async function gen(prompt: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { text } = await ${CALL};
      return text;
    } catch {
      await sleep(500 * 2 ** attempt);
    }
  }
  throw new Error("failed");
}
`;
    const [a, b, c] = [once, billed, onError].map((g) => run(app(g)));
    for (const r of [b, c]) assert.ok(!r.findings.some((x) => x.rule === "BK003" || x.rule === "BK004"), brief(r));
    const ceil = (r) => r.findings.find((x) => x.rule === "BK002").cost.ceiling;
    assert.ok(ceil(a) && ceil(b) && ceil(c), brief(b));
    assert.equal(ceil(b).low, Math.round(ceil(a).low * 3 * 1e6) / 1e6);
    assert.ok(ceil(b).working.some((w) => /3 attempts/.test(w)), ceil(b).working.join("\n"));
    assert.equal(ceil(c).low, ceil(a).low, "retries after errors are not multiplied");
    const pc = b.inventory.paid_calls.find((p) => p.location.file === "lib/gen.ts");
    assert.deepEqual({ kind: pc.app_retry.kind, attempts: pc.app_retry.attempts }, { kind: "billed", attempts: 3 });
  });

  test("SDK retries, even a large maxRetries, are not BK004", () => {
    const gen = `export async function gen(prompt: string) {
  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 400, maxRetries: 10 });
  return text;
}
`;
    const r = run(app(gen));
    assert.ok(!r.findings.some((x) => x.rule === "BK004"), brief(r));
  });
});

// ---------- BK009 ----------

const CLIENT_KEY = `"use client";
import OpenAI from "openai";
const client = new OpenAI({ apiKey: process.env.NEXT_PUBLIC_OPENAI_API_KEY, dangerouslyAllowBrowser: true }); // #ctor
export function Ask() {
  async function go(q: string) {
    const r = await client.responses.create({ model: "gpt-6-luna", input: q, max_output_tokens: 50 }); // #call
    return r.output_text;
  }
  return <button onClick={() => go("hi")}>Ask</button>;
}
`;

describe("BK009: a provider key or client in browser code", () => {
  test("a client with the key in a \"use client\" file: one confirmed Critical finding for the file, at the first line that exposes it", () => {
    const r = run({ "app/ask.tsx": CLIENT_KEY });
    const fs = r.findings.filter((x) => x.rule === "BK009");
    assert.equal(fs.length, 1, brief(r));
    const f = fs[0];
    assert.equal(f.location.line, lineOf(CLIENT_KEY, "ctor"));
    assert.equal(f.severity, "Critical");
    assert.equal(f.tier, "confirmed");
    assert.equal(f.entry, null);
    assert.ok(f.notes.some((n) => /NEXT_PUBLIC_OPENAI_API_KEY/.test(n)) && f.notes.some((n) => /dangerouslyAllowBrowser/.test(n)), JSON.stringify(f.notes));
    assert.equal(f.cost.unbounded, true);
    assert.equal(r.cost.verdict, "HIGH RISK");
    // the browser call is not an unlinked call and gets no BK005 or "no entry point" review
    assert.ok(!r.findings.some((x) => x.rule !== "BK009"), brief(r));
    assert.equal(r.coverage.in_browser, 1);
    assert.equal(r.coverage.unlinked, 0);
  });

  test("dangerouslyAllowBrowser or a NEXT_PUBLIC_ provider key in server-only code: needs-review, one per line", () => {
    const server = `import OpenAI from "openai";
export const client = new OpenAI({ apiKey: process.env.NEXT_PUBLIC_OPENAI_API_KEY, dangerouslyAllowBrowser: true }); // #ctor
`;
    const r = run({ "lib/client.ts": server, "app/api/gen/route.ts": ROUTE(), "lib/gen.ts": GEN_HEAD + `export async function gen(prompt: string) { return ${CALL}; }\n` });
    const fs = r.findings.filter((x) => x.rule === "BK009");
    assert.ok(fs.length >= 1, brief(r));
    for (const f of fs) {
      assert.equal(f.tier, "needs-review", brief(r));
      assert.equal(f.location.line, lineOf(server, "ctor"));
    }
    assert.match(toReview(r), /browser/);
  });

  test("a module a \"use client\" file imports is in the browser bundle: needs-review, naming the import", () => {
    const lib = `import OpenAI from "openai";
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY }); // #ctor
export async function ask(q: string) {
  const r = await client.responses.create({ model: "gpt-6-luna", input: q, max_output_tokens: 50 });
  return r.output_text;
}
`;
    const page = `"use client";
import { ask } from "@/lib/ask"; // #import
export function Ask() { return <button onClick={() => ask("hi")}>Ask</button>; }
`;
    const r = run({ "lib/ask.ts": lib, "app/ask.tsx": page });
    const f = r.findings.find((x) => x.rule === "BK009");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review");
    assert.equal(f.location.file, "lib/ask.ts");
    assert.ok(f.review.some((x) => x.file === "app/ask.tsx" && x.line === lineOf(page, "import")), JSON.stringify(f.review));
  });

  test("not BK009: a server action imported by a client file, a publishable key, a plain server client", () => {
    const action = `"use server";
import OpenAI from "openai";
const client = new OpenAI();
export async function ask(q: string) {
  const r = await client.responses.create({ model: "gpt-6-luna", input: q, max_output_tokens: 50 });
  return r.output_text;
}
`;
    const page = `"use client";
import { ask } from "@/app/actions/ask";
const pk = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
export function Ask() { return <button onClick={() => ask(pk ?? "")}>Ask</button>; }
`;
    const r = run({ "app/actions/ask.ts": action, "app/ask.tsx": page });
    assert.ok(!r.findings.some((x) => x.rule === "BK009"), brief(r));
  });
});

// ---------- reachability review ----------

// A paid call in a callback handed to a factory, held in a registry, used by a tool, used by a route.
const REACH = {
  "lib/handler.ts": `export type Handler = { kind: string; run: (p: string) => Promise<string> };
export function createHandler(config: { kind: string; onRun: (p: string) => Promise<string> }): Handler {
  return { kind: config.kind, run: (p) => config.onRun(p) };
}
`,
  "handlers/text.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { createHandler } from "@/lib/handler";
export const textHandler = createHandler({
  kind: "text",
  onRun: async (p) => (await generateText({ model: openai("gpt-6-luna"), prompt: p })).text, // #paid
});
`,
  "lib/registry.ts": `import { textHandler } from "@/handlers/text";
export const handlers = [
  textHandler, // #ref1
];
`,
  "lib/tools.ts": `import { handlers } from "@/lib/registry";
export function runTool(kind: string, p: string) {
  const h = handlers.find((x) => x.kind === kind); // #ref2
  return h?.run(p);
}
`,
  "app/api/tool/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { runTool } from "@/lib/tools";
const pick = (h: any) => h;
const table: Record<string, any> = { run: pick(runTool) }; // #ref3
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const { kind, p } = await req.json();
  return Response.json(await table.run(kind, p));
}
`,
};

describe("reachability review: where an unlinked paid call is referenced", () => {
  const r = run(REACH);
  const item = r.review_items.find((it) => it.look_at.some((x) => x.file === "handlers/text.ts"));

  test("the review item lists the references to the function, the registry holding it, and what uses that", () => {
    assert.ok(item, JSON.stringify(r.review_items, null, 1));
    const lines = item.look_at.map((x) => `${x.file}:${x.line}`);
    for (const [file, tag] of [["lib/registry.ts", "ref1"], ["lib/tools.ts", "ref2"], ["app/api/tool/route.ts", "ref3"]]) {
      assert.ok(lines.includes(`${file}:${lineOf(REACH[file], tag)}`), `${file} #${tag} not in ${lines.join(", ")}`);
    }
    assert.ok(!lines.some((l) => /:1$/.test(l) && !l.startsWith("handlers/")), `import lines are not references: ${lines.join(", ")}`);
    assert.match(toReview(r), /textHandler/);
  });

  test("at most 8 reference lines per item", () => {
    const many = { ...REACH };
    for (let i = 0; i < 12; i++) many[`lib/use${i}.ts`] = `import { textHandler } from "@/handlers/text";\nexport const k${i} = textHandler.kind;\n`;
    const r2 = run(many);
    const it = r2.review_items.find((x) => x.look_at.some((l) => l.file === "handlers/text.ts"));
    const refs = it.look_at.filter((x) => x.file !== "handlers/text.ts");
    assert.ok(refs.length <= 8 && refs.length > 0, `${refs.length} reference lines`);
    assert.ok(it.look_at.some((x) => /more/.test(x.what)), "says that more references were not listed");
  });

  test("an owner's answer is recorded with decided_by \"user\" and shown in the note", () => {
    const r2 = run({ ...REACH, ".bankrupt.json": JSON.stringify({ reachable: [{ ref: item.ref, reason: "the owner answered yes: users can trigger textHandler", decided_by: "user" }] }) });
    const f = r2.findings.find((x) => x.location.file === "handlers/text.ts");
    assert.equal(f.tier, "confirmed", brief(r2));
    assert.ok(f.notes.some((n) => /decided by: user/.test(n)), JSON.stringify(f.notes));
    assert.ok(!r2.skipped.some((s) => s.kind === "config-error"), JSON.stringify(r2.skipped));
  });

  test("decided_by must be \"user\" or \"agent\"", () => {
    const r2 = run({ ...REACH, ".bankrupt.json": JSON.stringify({ not_guards: [{ ref: item.ref, reason: "x", decided_by: "someone" }] }) });
    assert.ok(r2.skipped.some((s) => s.kind === "config-error" && /decided_by/.test(s.detail)), JSON.stringify(r2.skipped));
  });
});
