// Fixes after the first /bankrupt runs: coverage settled by review decisions ("reachable",
// "unreachable"), output caps read from constant tables, the "ip-rate" guard type, and report
// polish (identical findings grouped, a plain worst-case line, a one-line missing-packages note).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toReview, toText } from "../src/report.mjs";
import { scan, words, writeProject } from "./helpers.mjs";

const brief = (r) => r.findings.map((f) => `${f.id} ${f.rule} ${f.severity} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.file}` : ""}`).join("\n");
const lineOf = (text, name) => text.split("\n").findIndex((l) => l.includes(`// #${name}`)) + 1;

const PKG = JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0" } });
const TSCONFIG = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } });
const AUTH = `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`;
const QUOTA = `export async function checkQuota(id: string): Promise<boolean> { return id.length > 0; }
`;
const IPLIMIT = `export async function limitByIp(req: Request): Promise<boolean> { return !!req.headers.get("x-real-ip"); }
`;
const base = { "package.json": PKG, "tsconfig.json": TSCONFIG, "lib/auth.ts": AUTH, "lib/quota.ts": QUOTA, "lib/ip.ts": IPLIMIT };
const route = (imports, body) => `import { headers } from "next/headers";
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { auth } from "@/lib/auth";
import { checkQuota } from "@/lib/quota";
import { limitByIp } from "@/lib/ip";
${imports}
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  const body = await req.json();
  ${body}
}
`;
const run = (files) => scan(writeProject({ ...base, ...files }), { date: "2026-12-12" });
const LUNA = (cap = "maxOutputTokens: 300") => `const { text } = await generateText({ model: openai("gpt-6-luna"), prompt: body.prompt, ${cap} }); // #call`;
// Signed in and limited per user: nothing to report on this route but a cap issue.
const LIMITED = `import { Ratelimit } from "@upstash/ratelimit";
const rl = new Ratelimit({ limiter: Ratelimit.slidingWindow(10, "60 s") } as any);`;
const limitedRoute = (cap) => route(LIMITED, `const { success } = await rl.limit(session.user.id);
  if (!success) return new Response("slow", { status: 429 });
  ${LUNA(cap)}
  return Response.json(text);`);

// ---------- 2. coverage settled by review ----------

const ORPHAN = `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const summarize = (p: string) => generateText({ model: openai("gpt-6-luna"), prompt: p }); // #o1
export const tag = (p: string) => generateText({ model: openai("gpt-6-luna"), prompt: p }); // #o2
(globalThis as any).digest = [summarize, tag]; // registered by the nightly digest
`;
const orphanApp = { "app/api/ok/route.ts": limitedRoute(), "lib/orphan.ts": ORPHAN };

describe("2. a review decision on an unlinked paid call settles coverage", () => {
  const before = run(orphanApp);
  const item = before.review_items.find((it) => it.look_at.some((x) => x.file === "lib/orphan.ts"));

  test("before: two of three paid calls unlinked, INCOMPLETE, one review item for them", () => {
    assert.equal(before.coverage.unlinked, 2);
    assert.equal(before.coverage.incomplete, true);
    assert.equal(before.cost.verdict, "INCOMPLETE");
    assert.ok(item, JSON.stringify(before.review_items, null, 1));
  });

  test("\"reachable\" with no route: the findings are confirmed, but the scan stays INCOMPLETE", () => {
    const r = run({ ...orphanApp, ".bankrupt.json": JSON.stringify({ reachable: [{ ref: item.ref, reason: "called by the nightly digest users opt into" }] }) });
    assert.equal(r.coverage.reachable_no_route, 2);
    assert.equal(r.coverage.incomplete, true);
    assert.equal(r.cost.verdict, "INCOMPLETE");
    assert.equal(r.review_items.length, 0, JSON.stringify(r.review_items));
  });

  test("\"reachable\" through a named route: the calls count as linked, the findings are confirmed, the verdict leaves INCOMPLETE", () => {
    const r = run({ ...orphanApp, ".bankrupt.json": JSON.stringify({ reachable: [{ ref: item.ref, route: "app/api/ok/route.ts#POST", reason: "called by the nightly digest users opt into" }] }) });
    assert.equal(r.coverage.linked, 3);
    assert.equal(r.coverage.linked_by_review, 2);
    assert.equal(r.coverage.unlinked, 0);
    assert.equal(r.coverage.incomplete, false);
    assert.equal(r.review_items.length, 0, JSON.stringify(r.review_items));
    const fs = r.findings.filter((f) => f.location.file === "lib/orphan.ts");
    assert.equal(fs.length, 2, brief(r));
    for (const f of fs) {
      assert.equal(f.tier, "confirmed");
      assert.ok(f.notes.some((n) => /reachable by users.*nightly digest/.test(n)), JSON.stringify(f.notes));
    }
    assert.notEqual(r.cost.verdict, "INCOMPLETE", toText(r));
    assert.doesNotMatch(toText(r), /not linked|SCAN INCOMPLETE/);
    assert.match(toText(r, { explain: "all" }), /linked to an entry point: 3 \(2 by review\)/);
  });

  test("\"unreachable\": the findings are accepted with the reason, and the calls leave the unlinked count", () => {
    const r = run({ ...orphanApp, ".bankrupt.json": JSON.stringify({ unreachable: [{ ref: item.ref, reason: "a seed script, never deployed" }] }) });
    assert.equal(r.coverage.unlinked, 0);
    assert.equal(r.coverage.not_reachable, 2);
    assert.equal(r.coverage.incomplete, false);
    assert.equal(r.findings.filter((f) => f.location.file === "lib/orphan.ts").length, 0, brief(r));
    assert.equal(r.accepted.filter((a) => a.location.file === "lib/orphan.ts").length, 2);
    assert.ok(r.accepted.every((a) => /not reachable by users: a seed script/.test(a.reason)), JSON.stringify(r.accepted));
    assert.notEqual(r.cost.verdict, "INCOMPLETE");
  });

  test("an unlinked call with no finding can be decided by its own file:line", () => {
    const capped = ORPHAN.replaceAll("prompt: p })", "prompt: p, maxOutputTokens: 100 })");
    const r0 = run({ ...orphanApp, "lib/orphan.ts": capped });
    assert.equal(r0.review_items.length, 0, JSON.stringify(r0.review_items));
    assert.equal(r0.coverage.incomplete, true);
    const at = (n) => `lib/orphan.ts:${lineOf(capped, n)}`;
    const r = run({ ...orphanApp, "lib/orphan.ts": capped, ".bankrupt.json": JSON.stringify({ reachable: [{ ref: at("o1"), route: "/api/ok", reason: "x" }], unreachable: [{ ref: at("o2"), reason: "y" }] }) });
    assert.equal(r.coverage.linked_by_review, 1);
    assert.equal(r.coverage.not_reachable, 1);
    assert.equal(r.coverage.incomplete, false);
  });

  test("--review lists unlinked calls that have no review item while the scan is incomplete, and drops them once decided", () => {
    const capped = ORPHAN.replaceAll("prompt: p })", "prompt: p, maxOutputTokens: 100 })");
    const r0 = run({ ...orphanApp, "lib/orphan.ts": capped });
    const text = toReview(r0);
    assert.match(text, /UNLINKED PAID CALLS \(2\)/);
    assert.match(text, new RegExp(`ref: lib/orphan\\.ts:${lineOf(capped, "o1")}\\n`));
    const r = run({ ...orphanApp, "lib/orphan.ts": capped, ".bankrupt.json": JSON.stringify({ reachable: [{ ref: `lib/orphan.ts:${lineOf(capped, "o1")}`, reason: "x" }, { ref: `lib/orphan.ts:${lineOf(capped, "o2")}`, reason: "y" }] }) });
    assert.equal(toReview(r), "No review items.\n");
    assert.equal(r.inventory.paid_calls.filter((pc) => pc.review === "reachable").length, 2);
  });

  test("a stale or malformed entry is reported, never ignored", () => {
    const r = run({ ...orphanApp, ".bankrupt.json": JSON.stringify({ reachable: [{ ref: "lib/none.ts:3", reason: "x" }, { ref: "lib/orphan.ts:3" }], unreachable: "no" }) });
    const errs = r.skipped.filter((s) => s.kind === "config-error").map((s) => s.detail).join("\n");
    assert.match(errs, /reachable\[0\] \(lib\/none\.ts:3\) matches no review item or unlinked paid call/);
    assert.match(errs, /reachable\[1\] needs "ref"/);
    assert.match(errs, /unreachable must be a list/);
    assert.equal(r.coverage.incomplete, true);
  });
});

// ---------- 3. output caps read from constant tables ----------

describe("3. an output cap read from a constant table", () => {
  const TABLE = (decl, rows) => `export type Caps = { maxOut: number };
${decl} CAPS: Record<string, Caps> = { // #table
${rows}
};
`;
  const SMALL = `  basic: { maxOut: 300 },\n  pro: { maxOut: 2000 },`;
  const BIG = `  basic: { maxOut: 300 },\n  pro: { maxOut: 90000 },`;
  const capRoute = (cap) => route(`${LIMITED}\nimport { CAPS } from "@/lib/caps";`, `const { success } = await rl.limit(session.user.id);
  if (!success) return new Response("slow", { status: 429 });
  ${LUNA(`maxOutputTokens: ${cap}`)}
  return Response.json(text);`);
  const cap5 = (r) => r.findings.filter((f) => f.rule === "BK005");
  const capOf = (r) => r.inventory.paid_calls[0].output_cap;

  test("in another file, indexed at run time: the largest value is the cap, and no review item", () => {
    const r = run({ "lib/caps.ts": TABLE("export const", SMALL), "app/api/c/route.ts": capRoute("CAPS[body.plan].maxOut") });
    assert.deepEqual({ status: capOf(r).status, value: capOf(r).value }, { status: "const", value: 2000 });
    assert.deepEqual(cap5(r), [], brief(r));
    assert.equal(r.review_items.length, 0, JSON.stringify(r.review_items));
  });

  test("a largest value near the model's maximum is a confirmed BK005 with that cap", () => {
    const r = run({ "lib/caps.ts": TABLE("export const", BIG), "app/api/c/route.ts": capRoute("CAPS[body.plan].maxOut") });
    const [f] = cap5(r);
    assert.ok(f, brief(r));
    assert.equal(f.tier, "confirmed");
    assert.equal(f.cap.value, 90000);
  });

  test("a constant key reads that row, not the largest", () => {
    const r = run({ "lib/caps.ts": TABLE("export const", BIG), "app/api/c/route.ts": capRoute(`CAPS["basic"].maxOut`) });
    assert.equal(capOf(r).value, 300);
    assert.deepEqual(cap5(r), [], brief(r));
  });

  test("a table that is not constant is needs-review, and its item lists the table's definition lines", () => {
    const caps = TABLE("export let", SMALL);
    const r = run({ "lib/caps.ts": caps, "app/api/c/route.ts": capRoute("CAPS[body.plan].maxOut") });
    const [f] = cap5(r);
    assert.equal(f?.tier, "needs-review", brief(r));
    assert.equal(r.review_items.length, 1, JSON.stringify(r.review_items, null, 1));
    const lines = r.review_items[0].look_at.map((x) => `${x.file}:${x.line}`);
    assert.ok(lines.includes(`lib/caps.ts:${lineOf(caps, "table")}`), lines.join(", "));
    assert.ok(lines.some((l) => l.startsWith("app/api/c/route.ts:")), lines.join(", "));
    assert.match(r.review_items[0].look_at.find((x) => x.file === "lib/caps.ts").what, /lines \d+-\d+/);
  });

  test("a row computed at run time also lists the definition lines", () => {
    const caps = TABLE("export const", `  basic: { maxOut: 300 },\n  pro: { maxOut: Number(process.env.PRO_CAP) },`);
    const r = run({ "lib/caps.ts": caps, "app/api/c/route.ts": capRoute("CAPS[body.plan].maxOut") });
    assert.equal(cap5(r)[0]?.tier, "needs-review", brief(r));
    assert.ok(r.review_items[0].look_at.some((x) => x.file === "lib/caps.ts" && x.line === lineOf(caps, "table")), JSON.stringify(r.review_items[0].look_at));
  });
});

// ---------- 4. the "ip-rate" guard type ----------

describe("4. a limit keyed only by IP: BK002 at High with the IP note", () => {
  const IP_GATE = `if (!(await limitByIp(req))) return new Response("slow down", { status: 429 }); // #gate`;
  const ipRoute = { "app/api/ip/route.ts": route("", `${IP_GATE}\n  ${LUNA()}\n  return Response.json(text);`) };

  test("declared in review as \"ip-rate\"", () => {
    const before = run(ipRoute);
    assert.equal(before.findings.find((f) => f.rule === "BK002")?.tier, "needs-review", brief(before));
    const r = run({ ...ipRoute, ".bankrupt.json": JSON.stringify({ guards: [{ function: "lib/ip.ts#limitByIp", type: "ip-rate" }] }) });
    assert.deepEqual(r.skipped.filter((s) => s.kind === "config-error"), []);
    const f = r.findings.find((x) => x.rule === "BK002");
    assert.ok(f, brief(r));
    assert.equal(f.severity, "High");
    assert.equal(f.tier, "confirmed");
    assert.equal(f.limiter.key, "ip");
    assert.ok(f.notes.some((n) => /keyed by IP address, not by user/.test(n)), JSON.stringify(f.notes));
    assert.match(toText(r), /HIGH {2}.*\(BK002\)\n.*\n {6}Cost: .*\n {6}note: limited by IP address only \(app\/api\/ip\/route\.ts:\d+\), not by user\n/);
  });

  test("found by the scanner: the same severity and note", () => {
    const r = run({ "app/api/ip/route.ts": route(LIMITED, `const { success } = await rl.limit(req.headers.get("x-forwarded-for") ?? "anon");
  if (!success) return new Response("slow", { status: 429 });
  ${LUNA()}
  return Response.json(text);`) });
    const f = r.findings.find((x) => x.rule === "BK002");
    assert.equal(f?.severity, "High", brief(r));
    assert.match(toText(r), /limited by IP address only/);
  });

  test("a bad type is still a config error", () => {
    const r = run({ ...ipRoute, ".bankrupt.json": JSON.stringify({ guards: [{ function: "lib/ip.ts#limitByIp", type: "ip" }] }) });
    assert.ok(r.skipped.some((s) => s.kind === "config-error" && /"auth", "rate", "ip-rate" or "operator"/.test(s.detail)), JSON.stringify(r.skipped));
  });
});

// ---------- 6. report polish ----------

describe("6. report polish", () => {
  test("identical findings on different lines are one entry with every location", () => {
    const three = route("", `const a = await generateText({ model: openai("gpt-6-luna"), prompt: body.p }); // #a
  const b = await generateText({ model: openai("gpt-6-luna"), prompt: a.text }); // #b
  const c = await generateText({ model: openai("gpt-6-luna"), prompt: b.text }); // #c
  return Response.json(c.text);`);
    const r = run({ "app/api/three/route.ts": three });
    const bk2 = r.findings.filter((f) => f.rule === "BK002");
    assert.equal(bk2.length, 3, brief(r));
    const text = toText(r);
    const all = text.split("\n");
    const heads = all.map((l, i) => [l, i]).filter(([l]) => /^ {2}F\S* +CRITICAL +.*\(BK002\)$/.test(l));
    assert.equal(heads.length, 1, text);
    const where = all[heads[0][1] + 1];
    assert.ok(where.includes(`app/api/three/route.ts:${lineOf(three, "a")}, ${lineOf(three, "b")}, ${lineOf(three, "c")}`), where);
    assert.match(heads[0][0], /^ {2}F\d+-F\d+ /);
    assert.match(text, /CONFIRMED FINDINGS \(6\)/);
  });

  test("the worst-case line says plainly that a limit exists but its size is unknown", () => {
    const quota = route("", `if (!(await checkQuota(session.user.id))) return new Response("slow down", { status: 429 });
  ${LUNA("")}
  return Response.json(text);`);
    const r = run({ "app/api/q/route.ts": quota, ".bankrupt.json": JSON.stringify({ guards: [{ function: "lib/quota.ts#checkQuota", type: "rate" }] }) });
    const text = toText(r);
    assert.match(words(text), /Worst case not priced \(F\d has a per-user limit \(lib\/quota\.ts#checkQuota\), but the scanner cannot tell how many requests it allows/, text);
    assert.doesNotMatch(text, /is not read by the scanner/);
  });

  test("the missing-packages note is one short line", () => {
    const r = run({ "app/api/three/route.ts": route("", `${LUNA()}\n  return Response.json(text);`) });
    assert.equal(r.packages.installed, false);
    const text = toText(r);
    const all = text.split("\n");
    const starts = all.map((l, i) => [l, i]).filter(([l]) => /^NOTE: .*not installed/.test(l));
    assert.equal(starts.length, 1, text);
    assert.equal(words(text).match(/not installed/g).length, 1, text);
    const i = starts[0][1];
    let j = i + 1;
    while (/^ {6}\S/.test(all[j] ?? "")) j++; // wrapped under "NOTE: "
    const note = words(all.slice(i, j).join("\n"));
    assert.ok(note.length <= 160, note);
    assert.match(note, /^NOTE: \d+ packages? not installed/);
    assert.match(note, /npm install/);
  });
});
