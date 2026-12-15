// Final repair pass (docs/rerun-final-build.md, section 4), with invented examples:
// 1. a check that stops the request inside a helper that is handed the code holding the paid call
//    (runMetered({ execute: async () => paidCall })) makes the finding needs-review, in the app or
//    in a workspace package;
// 2. a route wrapper is judged as a possible guard, also when its sign-in result is tested in a way
//    the scanner cannot prove, and on paths linked by review; who pays is traced through it;
// 3. a paid call in a function or method that nothing calls is never a confirmed finding;
// 4. BK005 does not apply to calls whose output is images;
// 5. every text report ends with its line count and a checksum.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { toText } from "../src/report.mjs";
import { binPath, repoRoot, scan, writeProject } from "./helpers.mjs";

const json = (o) => JSON.stringify(o);
const DATE = { date: "2026-12-13" };
const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.route}` : ""} [${f.review.map((x) => x.what).join(" | ")}]`).join("\n");
const TSCONFIG = json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const find = (r, rule, file) => r.findings.filter((f) => f.rule === rule && f.location.file === file);

// ---------- 1. a check inside a helper that runs the paid code ----------

const BUDGET = `export class QuotaExceededError extends Error {}
export async function checkBudget(team: string): Promise<{ type: "ok" } | { type: "error"; error: string }> {
  const used = await (globalThis as any).loadUsage(team);
  if (used >= 100) return { type: "error", error: "over" };
  return { type: "ok" };
}
`;
const RUNNER = (check) => `import { checkBudget, QuotaExceededError } from "./budget";
export async function runMetered<T>(args: { team: string; execute: (x: { team: string }) => Promise<T> }): Promise<T> {
${check ? `  const status = await checkBudget(args.team);
  if (status.type === "error") throw new QuotaExceededError(status.error);
` : ""}  return args.execute({ team: args.team });
}
`;
const RUNNER_DIRECT = `import { checkBudget, QuotaExceededError } from "./budget";
export async function runMetered<T>(team: string, execute: () => Promise<T>): Promise<T> {
  const status = await checkBudget(team);
  if (status.type === "error") throw new QuotaExceededError(status.error);
  return execute();
}
`;
const ANSWER = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { runMetered } from "./executor";
export function answer(team: string, prompt: string) {
  return runMetered({ team, execute: async () => {
    const { text } = await generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 100 });
    return text;
  } });
}
`;
const ANSWER_DIRECT = ANSWER.replace("runMetered({ team, execute: async () => {", "runMetered(team, async () => {").replace("  } });", "  });");
const SIGNED_IN_ROUTE = (from) => `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { answer } from "${from}";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  return Response.json(await answer(session.user.id, await req.text()));
}
`;
const workspace = (pkgFiles) => writeProject({
  "pnpm-workspace.yaml": "packages:\n  - \"apps/*\"\n  - 'packages/*'\n",
  "package.json": json({ name: "repo", private: true }),
  "apps/web/package.json": json({ name: "web", dependencies: { next: "16.5.1", "better-auth": "1.6.0", "@acme/llm": "workspace:*" } }),
  "apps/web/tsconfig.json": TSCONFIG,
  "apps/web/lib/auth.ts": AUTH,
  "apps/web/app/api/chat/route.ts": SIGNED_IN_ROUTE("@acme/llm"),
  "packages/llm/package.json": json({ name: "@acme/llm", exports: { ".": "./dist/index.js" }, dependencies: { ai: "7.1.4", "@ai-sdk/openai": "4.0.133" } }),
  "packages/llm/src/budget.ts": BUDGET,
  ...pkgFiles,
});
const sameApp = (files) => writeProject({
  "package.json": json({ name: "web", dependencies: { next: "16.5.1", "better-auth": "1.6.0", ai: "7.1.4", "@ai-sdk/openai": "4.0.133" } }),
  "tsconfig.json": TSCONFIG,
  "lib/auth.ts": AUTH,
  "lib/llm/budget.ts": BUDGET,
  "app/api/chat/route.ts": SIGNED_IN_ROUTE("@/lib/llm/index"),
  ...files,
});
const PKG_CALL = "../../packages/llm/src/index.ts";

describe("1. a usage check in a helper that runs the paid code", () => {
  test("in a workspace package, handed as an object property: BK002 is needs-review and the helper is the review item", () => {
    const r = scan(join(workspace({ "packages/llm/src/executor.ts": RUNNER(true), "packages/llm/src/index.ts": ANSWER }), "apps/web"), DATE);
    const [f] = find(r, "BK002", PKG_CALL);
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review", brief(r));
    assert.equal(find(r, "BK001", PKG_CALL).length, 0, brief(r)); // the route signs in
    assert.ok(r.review_items.some((it) => it.function === "runMetered" && it.look_at.some((l) => /checks this before it calls the handler|refuses the request/.test(l.what))), json(r.review_items));
    assert.notEqual(r.cost.verdict, "HIGH RISK");
  });

  test("in a workspace package, handed as a plain argument: BK002 is needs-review", () => {
    const r = scan(join(workspace({ "packages/llm/src/executor.ts": RUNNER_DIRECT, "packages/llm/src/index.ts": ANSWER_DIRECT }), "apps/web"), DATE);
    const [f] = find(r, "BK002", PKG_CALL);
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review", brief(r));
  });

  test("the same code inside the app: BK002 is needs-review", () => {
    const r = scan(sameApp({ "lib/llm/executor.ts": RUNNER(true), "lib/llm/index.ts": ANSWER }), DATE);
    const [f] = find(r, "BK002", "lib/llm/index.ts");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review", brief(r));
  });

  test("a helper that runs the paid code with no check stays out of the review: BK002 is confirmed", () => {
    const r = scan(join(workspace({ "packages/llm/src/executor.ts": RUNNER(false), "packages/llm/src/index.ts": ANSWER }), "apps/web"), DATE);
    const [f] = find(r, "BK002", PKG_CALL);
    assert.ok(f, brief(r));
    assert.equal(f.tier, "confirmed", brief(r));
  });

  test("a helper that runs the paid code after a known sign-in check that throws clears BK001", () => {
    const r = scan(sameApp({
      "lib/llm/executor.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
export async function runSignedIn<T>(execute: () => Promise<T>): Promise<T> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) throw new Error("Unauthorized");
  return execute();
}
`,
      "lib/llm/index.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { runSignedIn } from "./executor";
export function answer(prompt: string) {
  return runSignedIn(async () => (await generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 100 })).text);
}
`,
      "app/api/chat/route.ts": `import { answer } from "@/lib/llm/index";\nexport async function POST(req: Request) {\n  return Response.json(await answer(await req.text()));\n}\n`,
    }), DATE);
    assert.equal(find(r, "BK001", "lib/llm/index.ts").length, 0, brief(r));
    assert.equal(find(r, "BK002", "lib/llm/index.ts")[0]?.tier, "confirmed", brief(r));
  });
});

// ---------- 2. route wrappers ----------

const ASK = `import OpenAI from "openai";
const client = new OpenAI();
export async function ask(q: string) {
  const r = await client.responses.create({ model: "gpt-6-luna", input: q, max_output_tokens: 100 });
  return r.output_text;
}
`;
// A sign-in helper the rules know (better-auth), whose result reaches the wrapper as { error } or { member }.
const HTTP = `import { auth } from "@/lib/auth";
export const forbidden = (m: string) => Response.json({ error: m }, { status: 403 });
async function loadMember(req: Request) {
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) return { error: Response.json({ error: "Authentication required" }, { status: 401 }) };
  return { member: session.user, session };
}
function wrap(staffOnly: boolean, handler: (req: Request, ctx: { member: any }) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    const r = await loadMember(req);
    if ("error" in r) return r.error;
    if (staffOnly && r.member.role !== "staff") return forbidden("Staff access required");
    return handler(req, { member: r.member });
  };
}
export function withStaff(handler: (req: Request, ctx: { member: any }) => Promise<Response>) { return wrap(true, handler); }
`;
const wrapped = (files) => writeProject({
  "package.json": json({ name: "app", dependencies: { next: "16.5.1", "better-auth": "1.6.0", openai: "7.73.0" } }),
  "tsconfig.json": TSCONFIG,
  "lib/auth.ts": AUTH,
  "lib/http.ts": HTTP,
  "lib/ask.ts": ASK,
  ...files,
});

describe("2. route wrappers", () => {
  test("a wrapper whose sign-in result the scanner cannot prove is checked is a review item, not nothing", () => {
    const r = scan(wrapped({
      "app/api/probe/route.ts": `import { withStaff } from "@/lib/http";\nimport { ask } from "@/lib/ask";\nasync function handle(req: Request) {\n  return Response.json(await ask(await req.text()));\n}\nexport const POST = withStaff(handle);\n`,
    }), DATE);
    const fs = r.findings.filter((f) => f.location.file === "lib/ask.ts" && (f.rule === "BK001" || f.rule === "BK002"));
    assert.ok(fs.length, brief(r));
    for (const f of fs) assert.equal(f.tier, "needs-review", brief(r));
    assert.ok(r.review_items.some((it) => it.function === "withStaff"), json(r.review_items));
  });

  test("the same wrapper on a route linked by review is judged too", () => {
    const r = scan(wrapped({
      // A lookup the scanner cannot follow: the call is linked to the route only by the review.
      "app/api/probe/route.ts": `import { withStaff } from "@/lib/http";\nimport { ask } from "@/lib/ask";\nconst tools: Record<string, (q: string) => Promise<string>> = Object.fromEntries([["ask", ask]]);\nasync function handle(req: Request) {\n  const { tool, q } = await req.json();\n  return Response.json(await tools[tool](q));\n}\nexport const POST = withStaff(handle);\n`,
      ".bankrupt.json": json({ reachable: [{ ref: "lib/ask.ts:4", route: "app/api/probe/route.ts#POST", reason: "tools[tool] -> ask" }] }),
    }), DATE);
    const fs = r.findings.filter((f) => f.location.file === "lib/ask.ts" && (f.rule === "BK001" || f.rule === "BK002"));
    assert.ok(fs.length && fs.every((f) => f.linked_by_review), brief(r));
    for (const f of fs) assert.equal(f.tier, "needs-review", brief(r));
    assert.ok(r.review_items.some((it) => it.function === "withStaff"), json(r.review_items));
  });

  test("who pays is traced through the wrapper: a key the wrapper takes from the request is the caller's", () => {
    const r = scan(wrapped({
      "lib/byok.ts": `export function withCallerKey(handler: (req: Request, key: string) => Promise<Response>) {\n  return async (req: Request) => handler(req, req.headers.get("x-provider-key")!);\n}\n`,
      "app/api/own/route.ts": `import OpenAI from "openai";\nimport { withCallerKey } from "@/lib/byok";\nasync function handle(req: Request, key: string) {\n  const client = new OpenAI({ apiKey: key });\n  const r = await client.responses.create({ model: "gpt-6-luna", input: await req.text(), max_output_tokens: 100 });\n  return Response.json(r.output_text);\n}\nexport const POST = withCallerKey(handle);\n`,
    }), DATE);
    assert.equal(r.findings.filter((f) => f.location.file === "app/api/own/route.ts").length, 0, brief(r));
    assert.ok(r.skipped.some((s) => s.kind === "user-key" && s.file === "app/api/own/route.ts"), json(r.skipped));
  });

  test("the owner's key passed by a wrapper is still the owner's", () => {
    const r = scan(wrapped({
      "lib/byok.ts": `export function withKey(handler: (req: Request, key: string) => Promise<Response>) {\n  return async (req: Request) => handler(req, process.env.OPENAI_API_KEY ?? "");\n}\n`,
      "app/api/own/route.ts": `import OpenAI from "openai";\nimport { withKey } from "@/lib/byok";\nasync function handle(req: Request, key: string) {\n  const client = new OpenAI({ apiKey: key });\n  const r = await client.responses.create({ model: "gpt-6-luna", input: await req.text(), max_output_tokens: 100 });\n  return Response.json(r.output_text);\n}\nexport const POST = withKey(handle);\n`,
    }), DATE);
    assert.equal(find(r, "BK001", "app/api/own/route.ts")[0]?.tier, "confirmed", brief(r));
  });

  test("a wrapper the scanner cannot read makes the finding needs-review", () => {
    const r = scan(wrapped({
      "app/api/probe/route.ts": `import { guarded } from "some-edge-kit";\nimport { ask } from "@/lib/ask";\nasync function handle(req: Request) {\n  return Response.json(await ask(await req.text()));\n}\nexport const POST = guarded(handle);\n`,
    }), DATE);
    const fs = r.findings.filter((f) => f.location.file === "lib/ask.ts" && f.rule === "BK001");
    assert.ok(fs.length, brief(r));
    for (const f of fs) assert.equal(f.tier, "needs-review", brief(r));
  });
});

// ---------- 3. paid calls nothing calls ----------

const NOTES = `import OpenAI from "openai";
const client = new OpenAI();
export class NoteService {
  async tidy(q: string) {
    const r = await client.responses.create({ model: "gpt-6-luna", input: q, max_output_tokens: 100 }); // line 5
    return r.output_text;
  }
  async outline(q: string) {
    const r = await client.responses.create({ model: "gpt-6-luna", input: q }); // line 9
    return r.output_text;
  }
}
`;
const notesApp = (extra = {}) => writeProject({
  "package.json": json({ name: "app", dependencies: { next: "16.5.1", openai: "7.73.0" } }),
  "tsconfig.json": TSCONFIG,
  "lib/notes.ts": NOTES,
  // The service is looked up by name, so the scanner cannot trace the call to tidy().
  "app/api/notes/route.ts": `import { NoteService } from "@/lib/notes";\nconst services: Record<string, any> = { notes: NoteService };\nexport async function POST(req: Request) {\n  const S = services[String(new URL(req.url).searchParams.get("s"))];\n  return Response.json(await new S().tidy(await req.text()));\n}\n`,
  ".bankrupt.json": json({ reachable: [{ ref: "unlinked:lib/notes.ts#NoteService", route: "app/api/notes/route.ts#POST", reason: "services[s] -> NoteService.tidy" }] }),
  ...extra,
});

describe("3. a paid call that nothing calls", () => {
  test("a class decided reachable: the called method's findings are confirmed, the uncalled method's are not", () => {
    const r = scan(notesApp(), DATE);
    const tidy = r.findings.filter((f) => f.location.file === "lib/notes.ts" && f.location.line === 5);
    const outline = r.findings.filter((f) => f.location.file === "lib/notes.ts" && f.location.line === 9);
    assert.ok(tidy.some((f) => f.rule === "BK001" && f.tier === "confirmed"), brief(r));
    assert.ok(outline.length, brief(r));
    for (const f of outline) assert.equal(f.tier, "needs-review", brief(r));
    assert.ok(outline.every((f) => f.review.some((x) => /Nothing in the scanned code calls outline/.test(x.what))), brief(r));
    assert.ok(!outline.some((f) => f.linked_by_review), "the review's route is not linked to a call nothing makes");
  });

  test("the uncalled call can be decided unreachable by its line", () => {
    const r = scan(notesApp({
      ".bankrupt.json": json({
        reachable: [{ ref: "unlinked:lib/notes.ts#NoteService", route: "app/api/notes/route.ts#POST", reason: "services[s] -> NoteService.tidy" }],
        unreachable: [{ ref: "lib/notes.ts:9", reason: "outline() is never called" }],
      }),
    }), DATE);
    assert.equal(r.findings.filter((f) => f.location.line === 9 && f.location.file === "lib/notes.ts").length, 0, brief(r));
    assert.ok(r.accepted.some((a) => a.location.line === 9 && /not reachable by users/.test(a.reason)), json(r.accepted));
  });

  test("a plain function nothing calls, decided reachable with no route, is not confirmed", () => {
    const r = scan(writeProject({
      "package.json": json({ name: "app", dependencies: { next: "16.5.1", openai: "7.73.0" } }),
      "lib/old.ts": `import OpenAI from "openai";\nconst client = new OpenAI();\nexport async function legacyDigest(q: string) {\n  const r = await client.responses.create({ model: "gpt-6-luna", input: q });\n  return r.output_text;\n}\n`,
      ".bankrupt.json": json({ reachable: [{ ref: "lib/old.ts:4", reason: "a user can trigger it" }] }),
    }), DATE);
    const fs = r.findings.filter((f) => f.location.file === "lib/old.ts");
    assert.ok(fs.length, brief(r));
    for (const f of fs) assert.equal(f.tier, "needs-review", brief(r));
  });
});

// ---------- 4. image output ----------

const IMG = (body) => writeProject({
  "package.json": json({ name: "app", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/google": "4.0.10" } }),
  "app/api/img/route.ts": `import { generateText } from "ai";\nimport { google } from "@ai-sdk/google";\nexport async function POST(req: Request) {\n  const { id, prompt } = await req.json();\n${body}\n}\n`,
});

describe("4. BK005 and calls whose output is images", () => {
  test("a model whose id names an image model gets no BK005", () => {
    const r = scan(IMG(`  const { text } = await generateText({ model: google("gemini-9-flash-image"), prompt });\n  return Response.json(text);`), DATE);
    assert.ok(r.findings.some((f) => f.rule === "BK001"), brief(r));
    assert.equal(r.findings.filter((f) => f.rule === "BK005").length, 0, brief(r));
  });

  test("a call whose result is read only for its files gets no BK005", () => {
    const r = scan(IMG(`  const { files } = await generateText({ model: google(id), prompt });\n  return Response.json(files.filter((f) => f.mediaType.startsWith("image/")).length);`), DATE);
    assert.equal(r.findings.filter((f) => f.rule === "BK005").length, 0, brief(r));
  });

  test("the same call read for its text still gets BK005", () => {
    const r = scan(IMG(`  const { text } = await generateText({ model: google(id), prompt });\n  return Response.json(text);`), DATE);
    assert.equal(r.findings.filter((f) => f.rule === "BK005").length, 1, brief(r));
  });
});

// ---------- 5. report fidelity ----------

describe("5. every text report ends with its line count and a checksum", () => {
  const r = scan(IMG(`  const { text } = await generateText({ model: google(id), prompt });\n  return Response.json(text);`), DATE);
  const sealed = (text) => {
    const lines = text.replace(/\n$/, "").split("\n");
    const last = lines.pop();
    const m = /^End of report: (\d+) lines above, checksum ([0-9a-f]{8})\.$/.exec(last);
    assert.ok(m, `last line: ${last}`);
    assert.equal(Number(m[1]), lines.length);
    assert.equal(m[2], createHash("sha256").update(`${lines.join("\n")}\n`).digest("hex").slice(0, 8));
  };
  test("the default report, --explain and --explain <id>", () => {
    sealed(toText(r));
    sealed(toText(r, { explain: "all" }));
    sealed(toText(r, { explain: "F1" }));
  });
  test("the command-line report", () => {
    const dir = IMG(`  const { text } = await generateText({ model: google(id), prompt });\n  return Response.json(text);`);
    const out = spawnSync(process.execPath, [binPath, dir, "--date", "2026-12-13"], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    sealed(out.stdout);
  });
  test("SKILL.md and the README say the scanner's own output is the authority, with the command to print it", () => {
    const skill = readFileSync(join(repoRoot, "skills", "bankrupt", "SKILL.md"), "utf8");
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
    for (const [name, text] of [["SKILL.md", skill], ["README.md", readme]]) {
      assert.match(text, /scanner's own output is the authority/, name);
      assert.match(text, /End of report/, name);
    }
    assert.match(skill, /`node "\$\{CLAUDE_SKILL_DIR\}\/scripts\/bankrupt\.mjs" \.`/);
    assert.match(readme, /node \.claude\/skills\/bankrupt\/scripts\/bankrupt\.mjs \./);
  });
});
