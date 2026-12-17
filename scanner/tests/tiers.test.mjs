// Two tiers after the second blind check (docs/hardening-phase2.md): "confirmed" when the
// whole path is traced and nothing on it could be a guard the rules do not know;
// "needs-review" otherwise, with the exact code to look at. Also: handler wrappers,
// caps in conditional spreads, optional caps, the coverage summary and declared guards.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toText } from "../src/report.mjs";
import { scan, writeProject } from "./helpers.mjs";

function lineOf(text, name) {
  const i = text.split("\n").findIndex((l) => l.includes(`// #${name}`));
  if (i < 0) throw new Error(`marker #${name} not found`);
  return i + 1;
}
const brief = (r) => r.findings.map((f) => `${f.rule} ${f.tier} ${f.location.file}:${f.location.line}`).sort();
const find = (r, rule, file) => r.findings.filter((f) => f.rule === rule && (f.location.file === file || f.entry?.file === file));
const reviewAt = (f) => f.review.map((x) => `${x.file}:${x.line}`);

const NEXT_PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0", openai: "6.9.0" } });
const NEXT_TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const AI = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 500 });
`;
const base = { "package.json": NEXT_PKG, "tsconfig.json": NEXT_TSCONFIG, "lib/auth.ts": AUTH, "lib/ai.ts": AI };

// Every finding of every report in this file obeys the tier rule.
function checkTiers(r) {
  for (const f of r.findings) {
    assert.ok(["confirmed", "needs-review"].includes(f.tier), `${f.rule} ${f.location.file}:${f.location.line} tier ${f.tier}`);
    if (f.tier === "confirmed") {
      assert.equal(f.confidence, "traced", `${f.rule} ${f.location.file}:${f.location.line} confirmed but ${f.confidence}`);
      assert.deepEqual(f.review, []);
    } else {
      assert.ok(f.review.length > 0, `${f.rule} ${f.location.file}:${f.location.line} needs review but lists nothing to look at`);
      for (const x of f.review) assert.ok(x.file && x.line > 0 && x.what, JSON.stringify(x));
    }
  }
}

// ---------- 1. tiers: code that could be a guard the rules do not know ----------

describe("tiers", () => {
  const files = {
    ...base,
    "lib/db.ts": `export async function getMessageCount(userId: string) { return userId.length; }
export async function findApiKey(key: string | null) { return key ? { owner: "x" } : null; }
`,
    "app/api/plain/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
export async function POST(req: Request) { // #plain
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const body = await req.json();
  if (!body.prompt) return new Response("bad", { status: 400 });
  return Response.json(await write(body.prompt));
}
`,
    "app/api/counted/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
import { getMessageCount } from "@/lib/db";
export async function POST(req: Request) { // #counted
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const count = await getMessageCount(session.user.id); // #countCall
  if (count > 100) return new Response("slow down", { status: 429 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/keyed/route.ts": `import { write } from "@/lib/ai";
import { findApiKey } from "@/lib/db";
export async function POST(req: Request) { // #keyed
  const key = await findApiKey(req.headers.get("x-api-key")); // #findKey
  if (!key) return new Response("no", { status: 401 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/open/route.ts": `import { write } from "@/lib/ai";
export async function POST(req: Request) { // #open
  return Response.json(await write(await req.text()));
}
`,
  };
  const r = scan(writeProject(files));
  const L = (f, n) => lineOf(files[f], n);

  test("a fully traced path with nothing guard-like on it is confirmed", () => {
    checkTiers(r);
    const [f] = find(r, "BK002", "app/api/plain/route.ts");
    assert.equal(f?.tier, "confirmed", brief(r).join("\n"));
    const [g] = find(r, "BK001", "app/api/open/route.ts");
    assert.equal(g?.tier, "confirmed");
  });

  test("request parsing tested before the paid call is not guard-like", () => {
    assert.deepEqual(find(r, "BK002", "app/api/plain/route.ts")[0].review, []);
  });

  test("a database call whose result stops the request makes BK002 needs-review, pointing at that call", () => {
    const [f] = find(r, "BK002", "app/api/counted/route.ts");
    assert.equal(f?.tier, "needs-review", brief(r).join("\n"));
    assert.deepEqual(reviewAt(f), [`app/api/counted/route.ts:${L("app/api/counted/route.ts", "countCall")}`]);
    assert.match(f.review[0].what, /getMessageCount/);
  });

  test("a service call that gates a route with no sign-in makes BK001 needs-review", () => {
    const [f] = find(r, "BK001", "app/api/keyed/route.ts");
    assert.equal(f?.tier, "needs-review", brief(r).join("\n"));
    assert.deepEqual(reviewAt(f), [`app/api/keyed/route.ts:${L("app/api/keyed/route.ts", "findKey")}`]);
  });

  test("the JSON report counts confirmed and needs-review findings; severity counts use confirmed only", () => {
    const confirmed = r.findings.filter((f) => f.tier === "confirmed");
    assert.equal(r.stats.confirmed, confirmed.length);
    assert.equal(r.stats.needs_review, r.findings.length - confirmed.length);
    assert.equal(r.stats.severity.Critical, confirmed.filter((f) => f.severity === "Critical").length);
  });

  test("the text report leads with confirmed findings and lists what to look at for the rest", () => {
    const text = toText(r);
    assert.match(text, /CONFIRMED FINDINGS \(\d+\)/);
    assert.match(text, /NEEDS REVIEW \(\d+ findings?, in \d+ review items?\)/);
    assert.ok(text.indexOf("CONFIRMED FINDINGS") < text.indexOf("NEEDS REVIEW"));
    assert.match(toText(r, { explain: "all" }), new RegExp(`look at: app/api/counted/route.ts:${L("app/api/counted/route.ts", "countCall")}`));
  });
});

// ---------- 2. handler wrappers ----------

describe("handler wrappers", () => {
  const files = {
    ...base,
    "lib/with-session.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
type Handler = (req: Request, userId: string) => Promise<Response>;
export const withSession = (handler: Handler) => async (req: Request) => {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  return handler(req, session.user.id);
};
`,
    "lib/with-key.ts": `type Handler = (req: Request) => Promise<Response>;
const KEYS = new Set(["a"]);
export function withApiKey(handler: Handler) {
  return async (req: Request) => {
    if (!KEYS.has(req.headers.get("x-key") ?? "")) return new Response("no", { status: 401 }); // #keyCheck
    return handler(req);
  };
}
`,
    "lib/with-log.ts": `type Handler = (req: Request) => Promise<Response>;
export const withLogging = (handler: Handler) => async (req: Request) => {
  console.log(req.url);
  return handler(req);
};
`,
    "app/api/session/route.ts": `import { write } from "@/lib/ai";
import { withSession } from "@/lib/with-session";
export const POST = withSession(async (req, userId) => Response.json(await write(userId + (await req.text()))));
`,
    "app/api/keyed/route.ts": `import { write } from "@/lib/ai";
import { withApiKey } from "@/lib/with-key";
export const POST = withApiKey(async (req) => Response.json(await write(await req.text())));
`,
    "app/api/logged/route.ts": `import { write } from "@/lib/ai";
import { withLogging } from "@/lib/with-log";
export const POST = withLogging(async (req) => Response.json(await write(await req.text())));
`,
    "app/api/vendor/route.ts": `import { write } from "@/lib/ai";
import { withTeam } from "@acme/edge-auth";
export const POST = withTeam(async (req: Request) => Response.json(await write(await req.text()))); // #vendor
`,
  };
  const r = scan(writeProject(files));

  test("a wrapper that checks sign-in before calling the handler is a sign-in guard", () => {
    checkTiers(r);
    assert.deepEqual(find(r, "BK001", "app/api/session/route.ts"), [], brief(r).join("\n"));
    const [f] = find(r, "BK002", "app/api/session/route.ts");
    assert.equal(f?.tier, "confirmed", brief(r).join("\n"));
  });

  test("a wrapper with a check the rules do not know makes the finding needs-review, pointing into the wrapper", () => {
    const [f] = find(r, "BK001", "app/api/keyed/route.ts");
    assert.equal(f?.tier, "needs-review", brief(r).join("\n"));
    assert.deepEqual(reviewAt(f), [`lib/with-key.ts:${lineOf(files["lib/with-key.ts"], "keyCheck")}`]);
  });

  test("a wrapper with no check at all leaves the finding confirmed", () => {
    const [f] = find(r, "BK001", "app/api/logged/route.ts");
    assert.equal(f?.tier, "confirmed", brief(r).join("\n"));
  });

  test("a wrapper the scanner cannot read makes the finding needs-review, pointing at the wrapper call", () => {
    const [f] = find(r, "BK001", "app/api/vendor/route.ts");
    assert.equal(f?.tier, "needs-review", brief(r).join("\n"));
    assert.deepEqual(reviewAt(f), [`app/api/vendor/route.ts:${lineOf(files["app/api/vendor/route.ts"], "vendor")}`]);
    assert.match(f.review[0].what, /withTeam/);
  });
});

// ---------- 3. caps: conditional spreads and optional values ----------

describe("output caps", () => {
  const files = {
    "package.json": JSON.stringify({ name: "caps", dependencies: { openai: "6.9.0" } }),
    "tsconfig.json": NEXT_TSCONFIG,
    "src/caps.ts": `import OpenAI from "openai";
const client = new OpenAI();
const LIMIT = 2048;
interface Opts { maxTokens?: number; reasoning?: boolean }
interface Settings { defaultMaxTokens?: number }
const settings: Settings = {};

export const bothBranches = (o: Opts) =>
  client.chat.completions.create({ model: "gpt-6-luna", messages: [], ...(o.reasoning ? { max_completion_tokens: LIMIT } : { max_tokens: LIMIT }) }); // #both
export const oneBranch = (o: Opts) =>
  client.chat.completions.create({ model: "gpt-6-luna", messages: [], ...(o.reasoning ? { max_completion_tokens: LIMIT } : {}) }); // #one
export const andSpread = (o: Opts) =>
  client.chat.completions.create({ model: "gpt-6-luna", messages: [], ...(o.reasoning && { max_tokens: LIMIT }) }); // #and
export const optional = (o: Opts) =>
  client.responses.create({ model: "gpt-6-luna", input: "x", max_output_tokens: o?.maxTokens ?? settings.defaultMaxTokens }); // #optional
export const withDefault = (o: Opts) =>
  client.responses.create({ model: "gpt-6-luna", input: "x", max_output_tokens: o.maxTokens ?? 1000 }); // #withDefault
export const either = (o: Opts) =>
  client.responses.create({ model: "gpt-6-luna", input: "x", max_output_tokens: o.reasoning ? 4000 : 1000 }); // #either
export const fromEnv = () =>
  client.responses.create({ model: "gpt-6-luna", input: "x", max_output_tokens: Number(process.env.MAX_OUT) }); // #fromEnv
`,
  };
  const r = scan(writeProject(files));
  const L = (n) => lineOf(files["src/caps.ts"], n);
  const at = (n) => r.findings.filter((f) => f.rule === "BK005" && f.location.line === L(n));

  test("a cap set in both branches of a conditional spread is read", () => {
    checkTiers(r);
    assert.deepEqual(at("both"), [], brief(r).join("\n"));
    assert.deepEqual(at("either"), []);
    assert.deepEqual(at("withDefault"), []);
  });

  test("a cap set in only one branch is a missing cap on the other", () => {
    assert.equal(at("one").length, 1, brief(r).join("\n"));
    assert.equal(at("and").length, 1, brief(r).join("\n"));
  });

  test("an optional cap with no default is a BK005 finding, not a skip", () => {
    const [f] = at("optional");
    assert.ok(f, brief(r).join("\n"));
    assert.ok(f.notes.some((n) => /undefined/.test(n)), f.notes.join("\n"));
    assert.ok(!r.skipped.some((s) => s.kind === "cap-not-resolved" && s.line === L("optional")));
  });

  test("a cap computed at run time is a needs-review finding that points at the cap", () => {
    const [f] = at("fromEnv");
    assert.equal(f?.tier, "needs-review", brief(r).join("\n"));
    assert.deepEqual([...new Set(reviewAt(f))], [`src/caps.ts:${L("fromEnv")}`]); // the cap, and who can trigger it, on one line
  });
});

// ---------- 4. coverage summary ----------

describe("coverage summary", () => {
  const linked = {
    ...base,
    "app/api/open/route.ts": `import { write } from "@/lib/ai";
export async function POST(req: Request) { return Response.json(await write(await req.text())); }
`,
    "worker/notes.py": "print('x')\n",
  };
  const unlinked = {
    "package.json": JSON.stringify({ name: "jobs", dependencies: { openai: "6.9.0" } }),
    "src/a.ts": `import OpenAI from "openai";
const c = new OpenAI();
export const a = () => c.responses.create({ model: "gpt-6-luna", input: "x", max_output_tokens: 100 });
export const b = () => c.responses.create({ model: "gpt-6-luna", input: "y", max_output_tokens: 100 });
`,
  };

  test("every report says how many paid calls are linked to an entry point and how many files were skipped", () => {
    const r = scan(writeProject(linked));
    assert.deepEqual(
      { paid_calls: r.coverage.paid_calls, linked: r.coverage.linked, unlinked: r.coverage.unlinked, incomplete: r.coverage.incomplete },
      { paid_calls: 1, linked: 1, unlinked: 0, incomplete: false },
    );
    assert.equal(r.coverage.files_skipped, 1);
    assert.match(toText(r, { explain: "all" }), /COVERAGE/);
  });

  test("when most paid calls are unlinked the report says plainly that the scan is incomplete", () => {
    const r = scan(writeProject(unlinked));
    assert.equal(r.coverage.unlinked, 2);
    assert.equal(r.coverage.incomplete, true);
    assert.match(toText(r), /scan is incomplete/i);
  });
});

// ---------- 5. guards declared in .bankrupt.json ----------

describe("guards declared in .bankrupt.json", () => {
  const files = {
    ...base,
    "lib/credits.ts": `export async function spendCredit(userId: string) { return userId !== ""; }
`,
    "lib/gate.ts": `export async function requireMember(req: Request) { return req.headers.get("x-member"); }
`,
    "app/api/credit/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
import { spendCredit } from "@/lib/credits";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  if (!(await spendCredit(session.user.id))) return new Response("no credits", { status: 402 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/member/route.ts": `import { write } from "@/lib/ai";
import { requireMember } from "@/lib/gate";
export async function POST(req: Request) {
  await requireMember(req);
  return Response.json(await write(await req.text()));
}
`,
    "app/api/vendor/route.ts": `import { write } from "@/lib/ai";
import { withTeam } from "@acme/edge-auth";
export const POST = withTeam(async (req: Request) => Response.json(await write(await req.text())));
`,
    ".bankrupt.json": JSON.stringify({
      guards: [
        { function: "lib/credits.ts#spendCredit", type: "rate" },
        { function: "lib/gate.ts#requireMember", type: "auth" },
        { function: "@acme/edge-auth#withTeam", type: "auth" },
        { function: "nohash", type: "auth" },
        { function: "lib/x.ts#y", type: "maybe" },
      ],
    }),
  };
  const r = scan(writeProject(files));

  test("a declared per-user limit removes BK002", () => {
    checkTiers(r);
    assert.deepEqual(find(r, "BK002", "app/api/credit/route.ts"), [], brief(r).join("\n"));
  });

  test("a declared sign-in check removes BK001, as a call or as a wrapper from a package", () => {
    assert.deepEqual(find(r, "BK001", "app/api/member/route.ts"), [], brief(r).join("\n"));
    assert.deepEqual(find(r, "BK001", "app/api/vendor/route.ts"), [], brief(r).join("\n"));
  });

  test("bad guard entries are reported as config errors", () => {
    const errs = r.skipped.filter((s) => s.kind === "config-error").map((s) => s.detail);
    assert.equal(errs.length, 2, errs.join("\n"));
  });
});

// ---------- 6. Express is experimental ----------

test("a report with Express routes says Express support is experimental", () => {
  const r = scan(writeProject({
    "package.json": JSON.stringify({ name: "ex", dependencies: { express: "5.1.0", openai: "6.9.0" } }),
    "src/app.ts": `import express from "express";
import OpenAI from "openai";
const app = express();
const client = new OpenAI();
app.post("/chat", async (req, res) => res.json(await client.responses.create({ model: "gpt-6-luna", input: req.body.q, max_output_tokens: 100 })));
app.listen(3000);
`,
  }));
  assert.ok(r.findings.length > 0);
  assert.ok(r.notes.some((n) => /Express/.test(n) && /experimental/i.test(n)), JSON.stringify(r.notes));
  assert.match(toText(r), /experimental/i);
});
