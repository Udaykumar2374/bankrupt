// The default report's layout: the summary box is 80 columns on every verdict, with long route names and
// unicode paths; no line of the default report is wider; every leak type has a plain title; --html is one
// self-contained page with the same content.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { cols, money, plainTitle, toHTML, toText, wrap } from "../src/report.mjs";
import { appDir, binPath, repoRoot, scan, tempDir, writeProject } from "./helpers.mjs";

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0", "@upstash/ratelimit": "2.0.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const base = {
  "package.json": PKG,
  "tsconfig.json": TSCONFIG,
  "lib/auth.ts": `import { betterAuth } from "better-auth";\nexport const auth = betterAuth({ emailAndPassword: { enabled: true } });\n`,
  "lib/quota.ts": `export async function checkQuota(id: string): Promise<boolean> { return id.length > 0; }\n`,
};
const route = (body, imports = "") => `import { headers } from "next/headers";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { auth } from "@/lib/auth";
import { checkQuota } from "@/lib/quota";
${imports}
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const body = await req.json();
  ${body}
}
`;
const open = `import { generateText } from "ai";\nimport { openai } from "@ai-sdk/openai";\nexport async function POST(req: Request) {\n  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: await req.text() });\n  return Response.json(text);\n}\n`;
const run = (files) => scan(writeProject({ ...base, ...files }));
const LONG = `これは-とても長いルート名-ünïcödé-é-🚀-${"segment-".repeat(8)}end`;

const reports = {
  "HIGH RISK, long unicode route": () => run({ [`app/api/${LONG}/[id]/route.ts`]: open }),
  "INCOMPLETE, review open": () => run({ "app/api/q/route.ts": route(`if (!(await checkQuota(session.user.id))) return new Response("slow", { status: 429 });\n  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: body.prompt, maxOutputTokens: 300 });\n  return Response.json(text);`) }),
  "INCOMPLETE, calls not linked": () => run({ [`lib/${LONG}.ts`]: `import { generateText } from "ai";\nimport { openai } from "@ai-sdk/openai";\nexport const go = (p: string) => generateText({ model: openai("gpt-6-luna"), prompt: p, maxOutputTokens: 100 });\n` }),
  "NO CONFIRMED SERIOUS LEAKS": () => run({ "app/api/q/route.ts": route(`const { success } = await rl.limit(session.user.id);\n  if (!success) return new Response("slow", { status: 429 });\n  const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: body.prompt });\n  return Response.json(text);`, `import { Ratelimit } from "@upstash/ratelimit";\nconst rl = new Ratelimit({ limiter: Ratelimit.slidingWindow(10, "60 s") } as any);`) }),
  "NO CONFIRMED LEAKS": () => scan(appDir("guarded", "quill")),
  "no paid calls": () => run({ "app/page.tsx": "export default function Page() { return null; }\n" }),
};
// corpus/verdicts: a High finding only (BK002 limited by IP address), and a Medium one only (the same, on a client
// whose base URL is set at run time, its review item settled in .bankrupt.json).
reports["MEDIUM RISK"] = () => scan(join(repoRoot, "corpus", "verdicts", "medium-risk"));
reports["LOW RISK"] = () => scan(join(repoRoot, "corpus", "verdicts", "low-risk"));

const boxOf = (text) => text.split("\n").slice(0, text.split("\n").indexOf(""));

describe("the summary box and the 80-column default report", () => {
  for (const [name, make] of Object.entries(reports)) {
    test(name, () => {
      const r = make();
      if (name !== "no paid calls") assert.equal(r.cost.verdict, name.split(",")[0]);
      const text = toText(r);
      for (const l of text.split("\n")) assert.ok(cols(l) <= 80, `${cols(l)} columns: ${l}`);
      const box = boxOf(text);
      assert.match(box[0], /^┌─+┐$/);
      assert.match(box.at(-1), /^└─+┘$/);
      for (const l of box) {
        assert.equal(cols(l), 80, l);
        assert.match(l, /^[│├┌└].*[│┤┐┘]$/, l);
      }
      const inside = box.map((l) => l.slice(2, -2).trimEnd()).join("\n");
      assert.match(inside, new RegExp(`Verdict: ${r.cost.verdict}`));
      assert.match(inside, /What one user could cost you/);
      assert.match(inside, /Fix first/);
      if (r.cost.verdict === "INCOMPLETE") assert.match(inside, /does not say the app is safe/);
      if (/^NO CONFIRMED/.test(r.cost.verdict)) assert.match(inside, /does not mean the app is safe/);
      // The only "safe" in the box is the one that says the app is not shown to be.
      assert.doesNotMatch(inside.replace(/does not (say|mean) the app is safe/g, ""), /safe/i);
      assert.match(text, /\nEnd of report: \d+ lines above, checksum [0-9a-f]{8}\.\n$/);
    });
  }

  test("the long unicode route keeps its characters, wrapped, not dropped", () => {
    const text = toText(reports["HIGH RISK, long unicode route"]());
    assert.match(text, /とても長いルート名/);
    assert.match(text.replace(/\n */g, ""), /segment-segment-segment/);
  });
});

describe("wrap and cols", () => {
  test("wide characters take two columns, combining marks none", () => {
    assert.equal(cols("ab"), 2);
    assert.equal(cols("長い"), 4);
    assert.equal(cols("é"), 1);
    assert.equal(cols("🚀"), 2);
  });
  test("a word wider than the line is cut, never past the width", () => {
    const lines = wrap(`  fix: ${"長".repeat(50)} and ${"x".repeat(120)}`, 40);
    for (const l of lines) assert.ok(cols(l) <= 40, l);
    assert.equal(lines.join("").replace(/ /g, "").length, `fix:${"長".repeat(50)}and${"x".repeat(120)}`.length);
  });
  test("control characters cannot break the layout", () => {
    assert.deepEqual(wrap("a\tb"), ["a?b"]);
  });
});

describe("rounding", () => {
  test("to the cent from $0.01, two significant figures below", () => {
    assert.equal(money(0), "$0");
    assert.equal(money(0.7875), "$0.79");
    assert.equal(money(1.282), "$1.28");
    assert.equal(money(25.2), "$25.20");
    assert.equal(money(1234.5), "$1,234.50");
    assert.equal(money(0.01), "$0.01");
    assert.equal(money(0.007), "$0.007");
    assert.equal(money(0.0012), "$0.0012");
    assert.equal(money(0.00999), "$0.01");
    assert.equal(money(0.000115), "$0.00012");
  });
});

// The box's three findings to fix first, by finding id.
const fixFirst = (text) => [...boxOf(text).join("\n").matchAll(/│ {3}\d\. .*\((BK\d{3}), (F[\d-F, ]+)\)/g)].map((m) => `${m[1]} ${m[2]}`);

describe("Fix first", () => {
  test("quill: the key in the browser first, then by severity, then by cost an hour", () => {
    // F3 BK009; F2 BK002 at $25.20 an hour before F1 BK001 at $1.26.
    assert.deepEqual(fixFirst(toText(scan(appDir("leaky", "quill")))), ["BK009 F3", "BK002 F2", "BK001 F1"]);
  });
  test("docbot: the key in the browser first, then the dearer Critical", () => {
    // F1 BK009; F2 BK002 at $18.90 an hour before F3 BK003 at $9.45; F5 BK004 at $18.90 is High, so after both.
    assert.deepEqual(fixFirst(toText(scan(appDir("leaky", "docbot")))), ["BK009 F1", "BK002 F2", "BK003 F3"]);
  });
});

describe("the README's sample report", () => {
  test("is the scanner's own output on corpus/leaky/quill, word for word", () => {
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8").replace(/\r\n/g, "\n");
    const sample = readme.slice(readme.indexOf("```\n", readme.indexOf("## Sample report")) + 4);
    assert.equal(sample.slice(0, sample.indexOf("```\n")), toText(scan(appDir("leaky", "quill"), { date: "2026-12-13" })));
  });
});

describe("plain titles", () => {
  test("every leak type has a plain-English title, with its code after it in the report", () => {
    const leaks = JSON.parse(readFileSync(join(repoRoot, "rules", "leaks.json"), "utf8"));
    for (const [rule, { title }] of Object.entries(leaks)) assert.notEqual(plainTitle({ rule, title }), title, rule);
    const text = toText(scan(appDir("leaky", "quill")));
    assert.match(text, /F3 {2}CRITICAL {2}Your AI key is visible in the browser \(BK009\)\n.*\n {6}Cost: no upper limit, because anyone who copies the key can use your\n {12}account\n/);
    assert.match(text, /Not priced: F3, because anyone who copies the key can use your account\./);
    assert.match(text, /Cost: no upper limit \(about \$25\.20 an hour at 1 request a second\)/);
    assert.match(text, /\nScanned 15 files: 6 routes, 5 AI calls, 6 loops\n/);
  });
});

describe("--html", () => {
  test("one self-contained page with the same verdict, findings, assumptions and last line", () => {
    const r = scan(appDir("leaky", "docbot"));
    const html = toHTML(r);
    const text = toText(r);
    assert.match(html, /^<!DOCTYPE html>/);
    assert.doesNotMatch(html, /<script|<link|@import|url\(|https?:/i);
    assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
    assert.match(html, /<h1>HIGH RISK<\/h1>/);
    for (const f of r.findings.filter((x) => x.tier === "confirmed")) assert.ok(html.includes(plainTitle(f).replace(/'/g, "&#39;")), f.id);
    assert.ok(html.includes(text.trimEnd().split("\n").pop()));
    assert.match(html, /All figures are estimates, not a bill/);
    assert.match(html, /Assumptions: 5 requests a day/);
    assert.match(html, /no upper limit, because anyone who copies the key can use your account/);
    assert.match(html, /<p class="made">Made with Bankrupt · github\.com\/Udaykumar2374\/bankrupt<\/p>/);
  });

  test("never tells the reader to run a command", () => {
    for (const app of ["quill", "docbot"]) {
      const words = toHTML(scan(appDir("leaky", app))).replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, " ");
      assert.doesNotMatch(words, /--[a-z]|\bnpm\b|\bnpx\b|\bnode\b/, app);
    }
    const missing = toHTML(scan(join(repoRoot, "corpus", "verdicts", "medium-risk")));
    assert.match(missing, /not installed in node_modules, so results may be incomplete: install them and scan again\./);
  });

  test("the CLI writes it beside the text report, and escapes what the code names", () => {
    const out = join(tempDir(), "report.html");
    const dir = writeProject({ ...base, "app/api/a&b/route.ts": open });
    const p = spawnSync(process.execPath, [binPath, dir, "--html", out, "--date", "2026-12-12"], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /^┌/);
    const html = readFileSync(out, "utf8");
    // The page shows the count and checksum of the text report printed in the same run.
    const last = p.stdout.trimEnd().split("\n").pop();
    assert.match(last, /^End of report: \d+ lines above, checksum [0-9a-f]{8}\.$/);
    assert.ok(html.includes(`whose last line is: ${last}</p>`), last);
    // With --json printed instead, the page still carries the default text report's line.
    const j = spawnSync(process.execPath, [binPath, dir, "--json", "--html", out, "--date", "2026-12-12"], { encoding: "utf8" });
    assert.equal(j.status, 0, j.stderr);
    assert.ok(readFileSync(out, "utf8").includes(`whose last line is: ${last}</p>`));
    assert.match(html, /a&#38;b/);
    assert.doesNotMatch(html, /a&b/);
    assert.equal(spawnSync(process.execPath, [binPath, dir, "--html"], { encoding: "utf8" }).status, 2);
  });
});
