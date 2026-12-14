// Hardening after the held-out check (docs/heldout-phase2.md): never crash, name hints
// that only lower confidence, guard results through Promise.all, Express routers passed
// to named functions, client base URLs, ignored test files, clients in class fields, and
// a note when packages are missing.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toText } from "../src/report.mjs";
import { loadRules } from "../src/rules.mjs";
import { linkPackages, scan, writeProject } from "./helpers.mjs";

function lineOf(text, name) {
  const i = text.split("\n").findIndex((l) => l.includes(`// #${name}`));
  if (i < 0) throw new Error(`marker #${name} not found`);
  return i + 1;
}
const brief = (r, rule) =>
  r.findings.filter((f) => !rule || f.rule === rule).map((f) => `${f.rule} ${f.location.file}:${f.location.line}`).sort();
const at = (r, rule, file, line) => r.findings.filter((f) => f.rule === rule && f.location.file === file && f.location.line === line);

const NEXT_PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0" } });
const NEXT_TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;

// ---------- 1. never crash ----------

describe("never crash", () => {
  // Held-out app B: a call with a hint name ("usage") inside the paid call's own settings.
  const files = {
    "package.json": NEXT_PKG,
    "tsconfig.json": NEXT_TSCONFIG,
    "lib/auth.ts": AUTH,
    "app/api/chat/route.ts": `import { headers } from "next/headers";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { auth } from "@/lib/auth";
const loggingOn = () => process.env.LOG_USAGE === "1";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const out = await generateText({ // #inner
    model: openai("gpt-6-luna"),
    prompt: await req.text(),
    maxOutputTokens: 200,
    ...(loggingOn() && { experimental_telemetry: { isEnabled: true } }),
  });
  return Response.json(out);
}
`,
  };

  test("a hint-named call inside the paid call's own arguments neither crashes the scan nor counts as a guard", () => {
    const r = scan(writeProject(files));
    const f = at(r, "BK002", "app/api/chat/route.ts", lineOf(files["app/api/chat/route.ts"], "inner"));
    assert.equal(f.length, 1, brief(r).join("\n"));
    assert.equal(f[0].confidence, "traced");
    assert.ok(!r.skipped.some((s) => s.kind === "internal-error"));
  });

  const two = {
    "package.json": NEXT_PKG,
    "tsconfig.json": NEXT_TSCONFIG,
    "lib/auth.ts": AUTH,
    "lib/boom.ts": `export const boomhintCheck = async (_id: string) => true;
export function boom() { return 1; }
`,
    "lib/ai.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt }); // #paid
`,
    "app/api/one/route.ts": `import { write } from "@/lib/ai";
import { boomhintCheck } from "@/lib/boom";
export async function POST(req: Request) { // #one
  if (!(await boomhintCheck("x"))) return new Response("no", { status: 429 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/two/route.ts": `import { write } from "@/lib/ai";
export async function POST(req: Request) { // #two
  return Response.json(await write(await req.text()));
}
`,
    "app/api/three/route.ts": `import { boom } from "kaboom";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  boom(); // #boom
  return Response.json(await write(await req.text()));
}
`,
  };

  // Faults injected through the rules: a pattern whose name test throws for one import,
  // and a hint list that throws for one call name.
  function faultyRules() {
    const rules = loadRules();
    const names = { has: (n) => { if (n === "boom") throw new Error("injected fault in a pattern"); return false; } };
    rules.paidCalls = [...rules.paidCalls, { ...rules.paidCalls[0], id: "fault", patterns: [{ module: "kaboom", names, steps: [], text: "kaboom#boom" }] }];
    rules.customHints = { some: (pred) => { if (pred("boomhint")) throw new Error("injected fault in a hint"); return false; } };
    return rules;
  }

  test("an error in one file or one path becomes a skipped entry and the scan goes on", () => {
    const r = scan(writeProject(two), { rules: faultyRules() });
    const errors = r.skipped.filter((s) => s.kind === "internal-error");
    assert.ok(errors.some((s) => s.file === "app/api/three/route.ts" && /injected fault in a pattern/.test(s.detail)), JSON.stringify(errors));
    assert.ok(errors.some((s) => s.file === "app/api/one/route.ts" && /injected fault in a hint/.test(s.detail)), JSON.stringify(errors));
    // The other doors and the paid call are still checked.
    assert.ok(r.findings.some((f) => f.rule === "BK001" && f.entry?.file === "app/api/two/route.ts"), brief(r).join("\n"));
    assert.ok(r.findings.some((f) => f.rule === "BK005" && f.location.file === "lib/ai.ts"));
  });
});

// ---------- 2. name hints ----------

describe("guard hints by name", () => {
  const files = {
    "package.json": NEXT_PKG,
    "tsconfig.json": NEXT_TSCONFIG,
    "lib/auth.ts": AUTH,
    "lib/ai.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 100 }); // #paid
`,
    "lib/usage.ts": `export function trackUsage(_id: string) { console.log("used"); }
export async function hasCredits(_id: string) { return Math.random() > 0.5; }
`,
    "app/api/logged/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
import { trackUsage } from "@/lib/usage";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  trackUsage(session.user.id);
  return Response.json(await write(await req.text()));
}
`,
    "app/api/tested/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
import { hasCredits } from "@/lib/usage";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  if (!(await hasCredits(session.user.id))) return new Response("no credits", { status: 402 }); // #credits
  return Response.json(await write(await req.text()));
}
`,
  };
  const r = scan(writeProject(files));
  const forEntry = (file) => r.findings.filter((f) => f.rule === "BK002" && f.entry?.file === file);

  test("a hint-named call whose result decides nothing is not a guard", () => {
    const [f] = forEntry("app/api/logged/route.ts");
    assert.ok(f, brief(r).join("\n"));
    assert.equal(f.confidence, "traced");
    assert.ok(!f.notes.some((n) => /trackUsage/.test(n)));
  });

  test("a hint-named call whose result stops the request lowers confidence but never removes the finding", () => {
    const [f] = forEntry("app/api/tested/route.ts");
    assert.ok(f, brief(r).join("\n"));
    assert.equal(f.confidence, "possible");
    assert.ok(f.notes.some((n) => /hasCredits/.test(n) && /\.bankrupt\.json/.test(n)));
  });
});

// ---------- 3. Promise.all ----------

describe("guard results through Promise.all", () => {
  const files = {
    "package.json": NEXT_PKG,
    "tsconfig.json": NEXT_TSCONFIG,
    "lib/auth.ts": AUTH,
    "lib/ai.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 100 });
`,
    "lib/session.ts": `import { headers } from "next/headers";
import { auth } from "./auth";
export async function requireUser() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) throw new Error("Unauthorized");
  return session.user;
}
`,
    "app/api/destructured/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
const checkBot = async () => ({ isBot: false });
export async function POST(req: Request) {
  const [bot, session] = await Promise.all([checkBot(), auth.api.getSession({ headers: await headers() })]);
  if (bot.isBot) return new Response("bot", { status: 403 });
  if (!session?.user) return new Response("no", { status: 401 });
  return Response.json(await write(await req.text()));
}
`,
    "app/api/thrown/route.ts": `import { requireUser } from "@/lib/session";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const [user, body] = await Promise.all([requireUser(), req.text()]);
  return Response.json(await write(body + user.id));
}
`,
    "app/api/ignored/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const [, text] = await Promise.all([auth.api.getSession({ headers: await headers() }), req.text()]);
  return Response.json(await write(text));
}
`,
  };
  const r = scan(writeProject(files));
  const rules = (file) => r.findings.filter((f) => f.entry?.file === file).map((f) => f.rule).sort();

  test("a session destructured from Promise.all and then checked is a sign-in check", () => {
    assert.deepEqual(rules("app/api/destructured/route.ts"), ["BK002"]);
  });

  test("a throwing check awaited through Promise.all is a sign-in check", () => {
    assert.deepEqual(rules("app/api/thrown/route.ts"), ["BK002"]);
  });

  test("a session in Promise.all whose slot is never read is still unchecked", () => {
    const f = r.findings.filter((x) => x.rule === "BK001" && x.entry?.file === "app/api/ignored/route.ts");
    assert.equal(f.length, 1, brief(r).join("\n"));
    assert.equal(f[0].confidence, "likely");
  });
});

// ---------- 4. Express routers passed to named functions ----------

describe("Express routers passed as parameters", () => {
  const files = {
    "package.json": JSON.stringify({ name: "srv", dependencies: { express: "4.21.2", openai: "7.73.0" } }),
    "index.js": `const express = require("express");
const { registerChat } = require("./routes/chat");
const { registerTools } = require("./routes/tools");
const app = express();
const apiRouter = express.Router();
registerChat(apiRouter);
registerTools(app, apiRouter);
app.use("/api", apiRouter);
app.listen(3001);
`,
    "routes/chat.js": `const OpenAI = require("openai");
const openai = new OpenAI();
function registerChat(router) {
  if (!router) return;
  router.post("/chat", async (req, res) => { // #chat
    const out = await openai.chat.completions.create({ model: "gpt-6-luna", messages: req.body.messages, max_tokens: 200 }); // #call
    res.json(out);
  });
}
module.exports = { registerChat };
`,
    "routes/tools.js": `const OpenAI = require("openai");
const openai = new OpenAI();
function registerTools(app, router) {
  router.post("/tools/run", async (req, res) => { // #tools
    res.json(await openai.chat.completions.create({ model: "gpt-6-luna", messages: [], max_tokens: 50 }));
  });
}
module.exports = { registerTools };
`,
  };
  const r = scan(writeProject(files));

  test("routes registered inside a named function on a router passed to it are doors, with the mount prefix", () => {
    const routes = r.inventory.entries.map((e) => `${e.route} ${e.location.file}:${e.location.line} ${e.mounted}`).sort();
    assert.deepEqual(routes, [
      `POST /api/chat routes/chat.js:${lineOf(files["routes/chat.js"], "chat")} true`,
      `POST /api/tools/run routes/tools.js:${lineOf(files["routes/tools.js"], "tools")} true`,
    ]);
  });

  test("those doors reach the paid calls", () => {
    const f = r.findings.filter((x) => x.rule === "BK001" && x.location.file === "routes/chat.js");
    assert.equal(f.length, 1, brief(r).join("\n"));
    assert.equal(f[0].confidence, "traced"); // require("openai") is traced from the source, installed or not
    assert.equal(f[0].entry.line, lineOf(files["routes/chat.js"], "chat"));
  });
});

// ---------- 5. client base URLs ----------

describe("client base URL", () => {
  const files = {
    "package.json": JSON.stringify({ name: "urls", type: "module", dependencies: { openai: "7.73.0", ai: "7.1.4", "@ai-sdk/openai": "4.0.133" } }),
    "src/clients.ts": `import OpenAI from "openai";
import { generateText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
const local = new OpenAI({ baseURL: "http://localhost:1234/v1", apiKey: "x" });
const fromEnv = new OpenAI({ baseURL: process.env.LMSTUDIO_URL });
const groq = new OpenAI({ baseURL: "https://api.groq.com/openai/v1" });
const plain = new OpenAI();
const ollama = createOpenAI({ baseURL: "http://127.0.0.1:11434/v1" });
class Kobold {
  basePath = process.env.KOBOLD_URL;
  client = new OpenAI({ baseURL: this.basePath });
  ask() { return this.client.chat.completions.create({ model: "x", messages: [] }); } // #kobold
}
export const k = new Kobold();
export const a = () => local.chat.completions.create({ model: "gpt-6-luna", messages: [] }); // #local
export const b = () => fromEnv.chat.completions.create({ model: "gpt-6-luna", messages: [] }); // #env
export const c = () => groq.chat.completions.create({ model: "llama-4", messages: [] }); // #groq
export const d = () => plain.chat.completions.create({ model: "gpt-6-luna", messages: [] }); // #plain
export const e = () => generateText({ model: ollama("llama3"), prompt: "x" }); // #ollama
`,
  };
  const L = (n) => lineOf(files["src/clients.ts"], n);
  const r = scan(writeProject(files));
  const bk5 = (n) => at(r, "BK005", "src/clients.ts", L(n));

  test("a client pointed at this machine is not billed: no finding, listed as skipped", () => {
    assert.deepEqual(bk5("local"), []);
    assert.deepEqual(bk5("ollama"), []);
    for (const n of ["local", "ollama"]) {
      assert.ok(r.skipped.some((s) => s.kind === "local-endpoint" && s.line === L(n)), n);
    }
  });

  test("a URL set at run time is a custom endpoint: lower severity, no price, the setting named", () => {
    for (const [n, env] of [["env", "LMSTUDIO_URL"], ["kobold", "KOBOLD_URL"]]) {
      const [f] = bk5(n);
      assert.ok(f, `${n}: ${brief(r).join("\n")}`);
      assert.equal(f.severity, "Low"); // no confirmed BK001 or BK002 on this call (realism pass, item 6)
      assert.ok(f.notes.some((x) => /severity is one level lower/.test(x)));
      assert.equal(f.endpoint.kind, "custom");
      assert.equal(f.endpoint.billed, "unknown");
      assert.deepEqual(f.endpoint.env, [env]);
      assert.ok(f.notes.some((x) => x.includes(env) && /\.bankrupt\.json/.test(x)));
    }
  });

  test("a known remote URL is a custom endpoint at full severity", () => {
    const [f] = bk5("groq");
    assert.equal(f.severity, "Low"); // no confirmed BK001 or BK002 on this call; not lowered for the endpoint
    assert.ok(!f.notes.some((x) => /one level lower/.test(x)));
    assert.deepEqual(f.endpoint, { kind: "custom", url: "https://api.groq.com/openai/v1", env: [], billed: true, client: { file: "src/clients.ts", line: 6 } });
  });

  test("the provider's own endpoint is unchanged", () => {
    const [f] = bk5("plain");
    assert.equal(f.severity, "Low"); // no confirmed BK001 or BK002 on this call
    assert.ok(!f.notes.some((x) => /one level lower/.test(x)));
    assert.equal(f.endpoint, null);
  });

  test("the setting is still named in JS when another file writes to process.env and @types/node is missing", () => {
    const r2 = scan(writeProject({
      "package.json": JSON.stringify({ name: "js", dependencies: { openai: "7.73.0" } }),
      "bot.js": "process.env.NTBA_FIX_350 = 1;\n",
      "lm.js": `const { OpenAI } = require("openai");
const lm = new OpenAI({ baseURL: process.env.LMSTUDIO_URL });
exports.go = () => lm.chat.completions.create({ model: "x", messages: [] });
`,
    }));
    assert.deepEqual(r2.findings.find((f) => f.rule === "BK005")?.endpoint?.env, ["LMSTUDIO_URL"]);
  });

  test(".bankrupt.json can declare a run-time URL local or billed", () => {
    const dir = writeProject({ ...files, ".bankrupt.json": JSON.stringify({ endpoints: { LMSTUDIO_URL: "local", KOBOLD_URL: "billed" } }) });
    const r2 = scan(dir);
    assert.deepEqual(at(r2, "BK005", "src/clients.ts", L("env")), []);
    const [f] = at(r2, "BK005", "src/clients.ts", L("kobold"));
    assert.equal(f.severity, "Low"); // no confirmed BK001 or BK002 on this call
    assert.ok(!f.notes.some((x) => /one level lower/.test(x)));
    assert.equal(f.endpoint.billed, true);
  });
});

// ---------- 6. test and script files ----------

test("test and script files are not scanned, and the skipped list says how many", () => {
  const paid = `import OpenAI from "openai";
const o = new OpenAI();
export const go = () => o.chat.completions.create({ model: "gpt-6-luna", messages: [] });
`;
  const r = scan(writeProject({
    "package.json": JSON.stringify({ name: "t", dependencies: { openai: "7.73.0" } }),
    "lib/models.test.ts": paid,
    "lib/chat.spec.js": paid,
    "src/__tests__/x.ts": paid,
    "scripts/seed.ts": paid,
    "endpoints/api/compatibility-test-script.cjs": paid,
    "src/real.ts": paid,
  }));
  assert.deepEqual(brief(r), ["BK005 src/real.ts:3"]);
  const s = r.skipped.find((x) => x.kind === "ignored-files");
  assert.ok(s, JSON.stringify(r.skipped));
  assert.match(s.detail, /^5 /);
});

// ---------- 7. clients in class fields and getters ----------

describe("SDK clients in class fields and getters", () => {
  const files = {
    "package.json": JSON.stringify({ name: "cls", dependencies: { openai: "7.73.0", "@anthropic-ai/sdk": "0.92.0" } }),
    "src/ts-field.ts": `import OpenAI from "openai";
export class Writer {
  private client: OpenAI;
  constructor() { this.client = new OpenAI(); }
  write() { return this.client.chat.completions.create({ model: "gpt-6-luna", messages: [] }); } // #tsField
}
`,
    "src/getter.js": `const OpenAI = require("openai");
class Groq {
  _client;
  constructor() { const client = new OpenAI({ apiKey: "k" }); this._client = client; }
  get client() { return this._client; }
  run() { return this.client.chat.completions.create({ model: "gpt-6-luna", messages: [] }); } // #getter
}
module.exports = Groq;
`,
    "src/ctor.js": `const Anthropic = require("@anthropic-ai/sdk");
class Claude {
  constructor() { this.anthropic = new Anthropic(); }
  reset() { this.anthropic = null; }
  run() { return this.anthropic.messages.create({ model: "claude-sonnet-5-5", max_tokens: 128000, messages: [] }); } // #ctor
}
module.exports = Claude;
`,
    "src/mixin.js": `const OpenAI = require("openai");
const mix = (bases) => class extends bases[0] {};
class Base { get client() { return this._client; } }
class Mixed extends mix([Base]) {
  constructor() { super(); this._client = new OpenAI(); }
  run() { return this.client.chat.completions.create({ model: "gpt-6-luna", messages: [] }); } // #mixin
}
module.exports = Mixed;
`,
  };
  const r = scan(writeProject(files));
  const call = (file, n) => r.inventory.paid_calls.find((c) => c.location.file === file && c.location.line === lineOf(files[file], n));

  test("clients in fields, constructor assignments and getters are traced from the source, without packages", () => {
    assert.equal(call("src/ts-field.ts", "tsField")?.identified, "source");
    assert.equal(call("src/getter.js", "getter")?.identified, "source");
    assert.equal(call("src/ctor.js", "ctor")?.identified, "source");
    assert.equal(at(r, "BK005", "src/ctor.js", lineOf(files["src/ctor.js"], "ctor")).length, 1, "128K cap on Sonnet is the maximum");
  });

  test("a getter inherited through a mixin is left as a possible paid call", () => {
    assert.equal(call("src/mixin.js", "mixin"), undefined);
    assert.ok(r.skipped.some((s) => s.kind === "possible-paid-call" && s.file === "src/mixin.js"));
  });

  test("the same with packages installed", () => {
    const dir = writeProject(files);
    linkPackages(dir, "ticketdesk");
    const r2 = scan(dir);
    for (const [file, n] of [["src/getter.js", "getter"], ["src/ctor.js", "ctor"]]) {
      const c = r2.inventory.paid_calls.find((x) => x.location.file === file && x.location.line === lineOf(files[file], n));
      assert.equal(c?.identified, "source", file);
    }
  });
});

// ---------- 8. missing packages ----------

test("when packages are missing the report says results may be incomplete", () => {
  const files = {
    "package.json": JSON.stringify({ name: "np", dependencies: { openai: "7.73.0" } }),
    "src/a.ts": `import OpenAI from "openai";
export const go = () => new OpenAI().chat.completions.create({ model: "gpt-6-luna", messages: [] });
`,
  };
  const r = scan(writeProject(files));
  assert.match(r.packages.note, /node_modules/);
  assert.match(r.packages.note, /incomplete/);
  assert.match(toText(r), /incomplete/);

  const dir = writeProject(files);
  linkPackages(dir, "cvforge");
  const r2 = scan(dir);
  assert.equal(r2.packages.note, null);
  assert.doesNotMatch(toText(r2), /may be incomplete/);
});
