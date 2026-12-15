// Last pass before release: the verdict never claims safety; a "reachable" decision names the
// route that reaches the call, and the scanner checks that route itself; operator-only doors
// (cron or webhook secret); route handlers built by a factory call; calls through an interface
// or base class linked to the classes that implement it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toReview, toText } from "../src/report.mjs";
import { scan, words, writeProject } from "./helpers.mjs";

const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.severity} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.route}` : ""}${f.linked_by_review ? " (review)" : ""}`).join("\n");
const lineOf = (text, name) => text.split("\n").findIndex((l) => l.includes(`// #${name}`)) + 1;

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const base = { "package.json": PKG, "tsconfig.json": TSCONFIG, "lib/auth.ts": AUTH };
const run = (files) => scan(writeProject({ ...base, ...files }), { date: "2026-12-12" });
const IMPORTS = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
`;
const SIGNED_IN = `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
`;
const SESSION = `const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });`;
const LIMIT = `import { Ratelimit } from "@upstash/ratelimit";
const rl = new Ratelimit({ limiter: Ratelimit.slidingWindow(10, "60 s") } as any);
`;
const LIMITED = `const { success } = await rl.limit(session.user.id);
  if (!success) return new Response("slow", { status: 429 });`;

// ---------- 1. the verdict never claims safety ----------

const capped = `${IMPORTS}${SIGNED_IN}${LIMIT}
export async function POST(req: Request) {
  ${SESSION}
  ${LIMITED}
  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: await req.text(), maxOutputTokens: 300 });
  return Response.json(text);
}
`;
const plainPage = `export default function Page() { return null; }
`;

describe("1. no verdict claims the app is safe", () => {
  test("nothing confirmed and nothing open: NO CONFIRMED LEAKS in what was checked, with what was and was not checked", () => {
    const r = run({ "app/api/ok/route.ts": capped, "app/about/page.tsx": plainPage });
    assert.equal(r.stats.findings, 0, brief(r));
    assert.equal(r.cost.verdict, "NO CONFIRMED LEAKS");
    const text = words(toText(r));
    assert.match(text, /Verdict: NO CONFIRMED LEAKS in what was checked/);
    assert.match(text, /Checked: 1 of 1 paid call traced to 1 route, checked for sign-in and a per-user limit; 1 more route reaches no paid call\./);
    assert.match(text, /Not checked: 0 paid calls no route reaches; 0 routes whose handler the scanner could not read; paid services the rules do not cover\./);
    assert.equal(r.coverage.routes.to_paid_calls, 1);
    assert.equal(r.coverage.routes.without_paid_calls, 1);
    assert.deepEqual(r.coverage.routes.not_read, []);
  });

  test("only Low findings and nothing open: NO CONFIRMED SERIOUS LEAKS in what was checked", () => {
    const r = run({ "app/api/ok/route.ts": capped.replace(", maxOutputTokens: 300", "") });
    assert.ok(r.findings.every((f) => f.tier === "confirmed" && f.severity === "Low"), brief(r));
    assert.equal(r.cost.verdict, "NO CONFIRMED SERIOUS LEAKS");
    assert.match(toText(r), /Verdict: NO CONFIRMED SERIOUS LEAKS in what was checked/);
  });

  test("a route whose handler cannot be read is listed as not checked", () => {
    const r = run({ "app/api/ok/route.ts": capped, "app/api/auth/[...all]/route.ts": `import { toNextJsHandler } from "better-auth/next-js";\nimport { auth } from "@/lib/auth";\nexport const { GET, POST } = toNextJsHandler(auth);\n` });
    assert.equal(r.coverage.routes.not_read.length, 1, JSON.stringify(r.coverage.routes)); // GET and POST share one line: one entry
    assert.match(words(toText(r)), /Not checked: 0 paid calls no route reaches; 1 route whose handler the scanner could not read/);
  });

  test("the words NO SERIOUS FINDINGS and NO CONFIRMED FINDINGS are gone from the scanner and the skill", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { repoRoot } = await import("./helpers.mjs");
    const files = [...readdirSync(join(repoRoot, "scanner", "src")).map((f) => join(repoRoot, "scanner", "src", f)),
      ...["SKILL.md", "references/review.md", "references/report-format.md", "references/findings.md"].map((f) => join(repoRoot, "skills", "bankrupt", f))];
    for (const f of files) assert.doesNotMatch(readFileSync(f, "utf8"), /NO SERIOUS FINDINGS|NO CONFIRMED FINDINGS/, f);
  });
});

// ---------- 2. a "reachable" decision names the route; the scanner checks that route ----------

// The worker runs a paid call the scanner cannot link: routes reach it only through a table indexed at run time.
const WORKER = `${IMPORTS}
export async function summarize(p: string) {
  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: p }); // #paid
  return text;
}
(globalThis as any).jobs = { summarize }; // registered at start-up
`;
const dispatch = (head, body) => `${head}
const jobs: Record<string, (p: string) => Promise<unknown>> = {};
export async function POST(req: Request) {
  ${body}
  const { kind, p } = await req.json();
  return Response.json(await jobs[kind](p));
}
`;
const OPEN = dispatch("", "");
const SIGNED = dispatch(SIGNED_IN, SESSION);
const SIGNED_LIMITED = dispatch(`${SIGNED_IN}${LIMIT}`, `${SESSION}\n  ${LIMITED}`);
const paidAt = `lib/worker.ts:${lineOf(WORKER, "paid")}`;
const decide = (route, extra = {}) => ({ ".bankrupt.json": JSON.stringify({ reachable: [{ ref: paidAt, ...(route ? { route } : {}), reason: "jobs.summarize is filled in at start-up", ...extra }] }) });

describe("2. a reachable decision names the route, and the scanner checks that route", () => {
  test("before: the call is unlinked and the scan is INCOMPLETE", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": OPEN });
    assert.equal(r.inventory.paid_calls.find((pc) => pc.location.file === "lib/worker.ts").reached_from.length, 0);
    assert.equal(r.cost.verdict, "INCOMPLETE");
  });

  test("an open route: BK001 confirmed at the paid call, from that route, marked path linked by review", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": OPEN, ...decide("app/api/jobs/route.ts#POST") });
    const f = r.findings.find((x) => x.rule === "BK001");
    assert.ok(f, brief(r));
    assert.equal(`${f.location.file}:${f.location.line}`, paidAt);
    assert.equal(f.entry.route, "/api/jobs");
    assert.equal(f.tier, "confirmed", brief(r));
    assert.equal(f.linked_by_review, true);
    assert.ok(f.notes.some((n) => /path linked by review.*start-up/i.test(n)), JSON.stringify(f.notes));
    assert.equal(r.cost.verdict, "HIGH RISK", brief(r));
    assert.match(words(toText(r)), /\(BK001\) lib\/worker\.ts:\d+ <- \/api\/jobs \(path linked by review\)/);
    // The output cap of the same call is now on a confirmed unlimited path: High, from the same route.
    const cap = r.findings.find((x) => x.rule === "BK005");
    assert.equal(cap.severity, "High", brief(r));
    assert.equal(cap.entry?.route, "/api/jobs");
    assert.equal(r.coverage.linked_by_review, 1);
    assert.equal(r.coverage.incomplete, false);
  });

  test("a signed-in route with no limit: BK002, no BK001", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": SIGNED, ...decide("app/api/jobs/route.ts#POST") });
    assert.deepEqual(r.findings.filter((f) => f.rule === "BK001" || f.rule === "BK002").map((f) => `${f.rule} ${f.tier}`), ["BK002 confirmed"], brief(r));
  });

  test("a signed-in, limited route: neither", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": SIGNED_LIMITED, ...decide("app/api/jobs/route.ts#POST") });
    assert.equal(r.findings.filter((f) => f.rule === "BK001" || f.rule === "BK002").length, 0, brief(r));
    assert.equal(r.findings.find((f) => f.rule === "BK005").severity, "Low");
  });

  test("the route may be named by its file:line or by the route the report shows", () => {
    for (const route of ["app/api/jobs/route.ts:3", "/api/jobs"]) {
      const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": OPEN, ...decide(route) });
      assert.ok(r.findings.some((f) => f.rule === "BK001" && f.linked_by_review), `${route}\n${brief(r)}`);
    }
  });

  test("a sign-in check in code the route reaches, but not before the end of the handler, leaves the finding for review", () => {
    const helper = `${SIGNED_IN}
export async function maybeCheck(flag: boolean) {
  if (flag) {
    const session = await auth.api.getSession({ headers: await headers() }); // #helper
    if (!session) throw new Error("no");
  }
}
`;
    const route = dispatch(`import { maybeCheck } from "@/lib/check";`, `await maybeCheck(Math.random() > 0.5);`);
    const r = run({ "lib/worker.ts": WORKER, "lib/check.ts": helper, "app/api/jobs/route.ts": route, ...decide("app/api/jobs/route.ts#POST") });
    const f = r.findings.find((x) => x.rule === "BK001");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review", brief(r));
    assert.ok(f.review.some((x) => x.file === "lib/check.ts"), JSON.stringify(f.review));
  });

  test("reachable with no route: the decision is kept, but the scan stays INCOMPLETE and says why", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": OPEN, ...decide(null) });
    assert.equal(r.coverage.reachable_no_route, 1);
    assert.equal(r.coverage.incomplete, true);
    assert.equal(r.cost.verdict, "INCOMPLETE");
    assert.equal(r.findings.filter((f) => f.rule === "BK001").length, 0, brief(r));
    assert.match(words(toText(r)), /1 paid call decided reachable with no route named/);
  });

  test("a route that matches no entry point is reported and counts as no route", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": OPEN, ...decide("app/api/nope/route.ts#POST") });
    assert.ok(r.skipped.some((s) => s.kind === "config-error" && /route app\/api\/nope\/route\.ts#POST matches no entry point/.test(s.detail)), JSON.stringify(r.skipped));
    assert.equal(r.coverage.incomplete, true);
  });

  test("a route must be a string", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": OPEN, ...decide(42) });
    assert.ok(r.skipped.some((s) => s.kind === "config-error" && /reachable\[0\] route/.test(s.detail)), JSON.stringify(r.skipped));
  });

  test("--review asks for the route", () => {
    const r = run({ "lib/worker.ts": WORKER, "app/api/jobs/route.ts": OPEN });
    assert.match(toReview(r), /name the route or server function/);
  });
});

// ---------- 3. operator-only doors ----------

const cronRoute = (check, head = "") => `${IMPORTS}${head}
export async function GET(req: Request) {
  ${check}
  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: "weekly digest" });
  return Response.json(text);
}
`;
const CRON_FN = `export function authenticate(req: Request) {
  return req.headers.get("authorization") === "Bearer " + process.env.CRON_SECRET;
}
`;
const doorFindings = (r) => r.findings.filter((f) => f.rule === "BK001" || f.rule === "BK002");

describe("3. a route only the operator can call (cron or webhook secret)", () => {
  test("a declared operator guard clears BK001 and BK002; the output cap stays, Low", () => {
    const files = { "lib/cron.ts": CRON_FN, "app/api/cron/route.ts": cronRoute(`if (!authenticate(req)) return new Response("no", { status: 401 });`, `import { authenticate } from "@/lib/cron";\n`) };
    const before = run(files);
    assert.ok(doorFindings(before).length > 0, brief(before));
    const r = run({ ...files, ".bankrupt.json": JSON.stringify({ guards: [{ function: "lib/cron.ts#authenticate", type: "operator" }] }) });
    assert.equal(doorFindings(r).length, 0, brief(r));
    assert.equal(r.findings.find((f) => f.rule === "BK005").severity, "Low");
    assert.ok(!r.skipped.some((s) => s.kind === "config-error"), JSON.stringify(r.skipped));
  });

  test("the inline check Vercel documents is recognised with no configuration", () => {
    const r = run({ "app/api/cron/route.ts": cronRoute(`if (req.headers.get("authorization") !== \`Bearer \${process.env.CRON_SECRET}\`) {\n    return new Response("Unauthorized", { status: 401 });\n  }`) });
    assert.equal(doorFindings(r).length, 0, brief(r));
  });

  test("an equality check around the call counts; an inequality check around it does not", () => {
    const wrap = (op) => `${IMPORTS}
export async function GET(req: Request) {
  if (req.headers.get("x-webhook-secret") ${op} process.env.WEBHOOK_SECRET) {
    const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: "x" });
    return Response.json(text);
  }
  return new Response("no", { status: 401 });
}
`;
    assert.equal(doorFindings(run({ "app/api/hook/route.ts": wrap("===") })).length, 0);
    assert.ok(doorFindings(run({ "app/api/hook/route.ts": wrap("!==") })).length > 0);
  });

  test("a comparison with a value that is not a secret is not an operator check", () => {
    const r = run({ "app/api/cron/route.ts": cronRoute(`if (req.headers.get("x-mode") !== process.env.APP_MODE) return new Response("no", { status: 401 });`) });
    assert.ok(doorFindings(r).length > 0, brief(r));
  });
});

// ---------- 4. route handlers built by a factory call ----------

const FACTORY = `${IMPORTS}
export function makeChatHandler(opts: { system: string }) {
  return async function handler(req: Request) {
    const { text } = await generateText({ model: openai("gpt-6-luna"), system: opts.system, prompt: await req.text() }); // #fcall
    return Response.json(text);
  };
}
export const createArrowHandler = (opts: { system: string }) => async (req: Request) => {
  const { text } = await generateText({ model: openai("gpt-6-luna"), system: opts.system, prompt: await req.text() }); // #acall
  return Response.json(text);
};
`;

describe("4. export const POST = createHandler(...): the function the factory returns is the handler", () => {
  const r = run({
    "lib/chat.ts": FACTORY,
    "app/api/chat/route.ts": `import { makeChatHandler } from "@/lib/chat";\nexport const POST = makeChatHandler({ system: "be brief" });\n`,
    "app/api/arrow/route.ts": `import { createArrowHandler } from "@/lib/chat";\nexport const POST = createArrowHandler({ system: "be brief" });\n`,
  });

  test("both factory forms link the paid call to the route, with BK001 confirmed", () => {
    for (const [tag, route] of [["fcall", "/api/chat"], ["acall", "/api/arrow"]]) {
      const f = r.findings.find((x) => x.rule === "BK001" && x.location.line === lineOf(FACTORY, tag));
      assert.ok(f, `${tag}\n${brief(r)}`);
      assert.equal(f.entry.route, route);
      assert.equal(f.tier, "confirmed");
    }
    assert.equal(r.coverage.unlinked, 0);
  });

  test("a sign-in check inside the returned handler still counts", () => {
    const guarded = FACTORY.replace("return async function handler(req: Request) {", `return async function handler(req: Request) {\n    ${SESSION}`).replace(IMPORTS, `${IMPORTS}${SIGNED_IN}`);
    const r2 = run({ "lib/chat.ts": guarded, "app/api/chat/route.ts": `import { makeChatHandler } from "@/lib/chat";\nexport const POST = makeChatHandler({ system: "x" });\n` });
    assert.equal(r2.findings.filter((f) => f.rule === "BK001" && f.entry?.route === "/api/chat").length, 0, brief(r2));
    assert.ok(r2.findings.some((f) => f.rule === "BK002" && f.entry?.route === "/api/chat"), brief(r2));
  });
});

// ---------- 5. a call through an interface or base class ----------

const PROVIDERS = `${IMPORTS}
export interface AIService { ask(p: string): Promise<string>; }
export abstract class Base implements AIService {
  abstract complete(p: string): Promise<string>;
  async ask(p: string) { return this.complete(p); }
}
export class Luna extends Base {
  async complete(p: string) {
    const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: p }); // #luna
    return text;
  }
}
export class Direct implements AIService {
  async ask(p: string) {
    const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: p }); // #direct
    return text;
  }
}
export class Never implements AIService {
  async ask(p: string) {
    const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: p }); // #never
    return text;
  }
}
export function getService(kind: string): AIService {
  return kind === "a" ? new Luna() : new Direct();
}
`;

describe("5. a call through an interface or base class reaches every class that implements it", () => {
  const r = run({
    "lib/ai.ts": PROVIDERS,
    "app/api/ask/route.ts": `import { getService } from "@/lib/ai";\nexport async function POST(req: Request) {\n  const s = getService("a");\n  return Response.json(await s.ask(await req.text()));\n}\n`,
  });
  const reached = (tag) => r.inventory.paid_calls.find((pc) => pc.location.line === lineOf(PROVIDERS, tag)).reached_from.length > 0;

  test("through an interface, and through an abstract method of a base class", () => {
    assert.ok(reached("direct"), brief(r));
    assert.ok(reached("luna"), brief(r));
    assert.ok(r.findings.some((f) => f.rule === "BK001" && f.location.line === lineOf(PROVIDERS, "luna") && f.tier === "confirmed"), brief(r));
  });

  test("a class nothing constructs is not linked", () => {
    assert.equal(reached("never"), false);
  });
});
