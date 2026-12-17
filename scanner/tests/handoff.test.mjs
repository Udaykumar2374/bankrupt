// Phase 3, step 0: a route that hands the incoming request (or its headers or body) to a
// function from an external package before the paid call may be verifying the caller there
// (a webhook signature, an SDK adapter). Its BK001 and BK002 are needs-review, with that call
// as the line to read.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scan, writeProject } from "./helpers.mjs";

const lineOf = (text, name) => text.split("\n").findIndex((l) => l.includes(`// #${name}`)) + 1;
const brief = (r) => r.findings.map((f) => `${f.rule} ${f.tier} ${f.location.file}:${f.location.line}${f.entry ? ` <- ${f.entry.file}` : ""}`).sort().join("\n");
const byEntry = (r, rule, file) => r.findings.filter((f) => f.rule === rule && f.entry?.file === file);
const reviewAt = (f) => f.review.map((x) => `${x.file}:${x.line}`);

const base = {
  "package.json": JSON.stringify({ name: "fixture", dependencies: { next: "16.5.1", ai: "7.1.4", "@ai-sdk/openai": "4.0.133", "better-auth": "1.6.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@/*": ["./*"] } } }),
  "lib/auth.ts": `import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
`,
  "lib/ai.ts": `import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
export const write = (prompt: string) => generateText({ model: openai("gpt-6-luna"), prompt, maxOutputTokens: 500 });
`,
  "lib/local.ts": `export async function logRequest(req: Request) { console.log(req.url); }
`,
};

const ROUTES = {
  // the whole request, to a package function
  "app/api/hook/route.ts": `import { write } from "@/lib/ai";
import { verifyWebhook } from "@acme/webhooks";
export async function POST(req: Request) {
  const event = await verifyWebhook(req); // #verify
  return Response.json(await write(String(event)));
}
`,
  // the body, through a variable, to a method of a package client
  "app/api/stripe/route.ts": `import Stripe from "stripe";
import { write } from "@/lib/ai";
const stripe = new Stripe("sk");
export async function POST(req: Request) {
  const body = await req.text();
  const event = stripe.webhooks.constructEvent(body, "sig", "secret"); // #construct
  return Response.json(await write(event.type));
}
`,
  // header values, inside an object literal
  "app/api/svix/route.ts": `import { Webhook } from "svix";
import { write } from "@/lib/ai";
export async function POST(req: Request) {
  const wh = new Webhook("secret");
  const payload = wh.verify("x", { "svix-id": req.headers.get("svix-id") ?? "" }); // #svix
  return Response.json(await write(String(payload)));
}
`,
  // signed in, no rate limit: BK002 is needs-review because of the hand-off
  "app/api/signed/route.ts": `import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { write } from "@/lib/ai";
import { checkBot } from "@acme/bot-check";
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("no", { status: 401 });
  await checkBot(req); // #bot
  return Response.json(await write(await req.text()));
}
`,
  // none of these is a hand-off: still confirmed
  "app/api/plain/route.ts": `import { NextResponse } from "next/server";
import { z } from "zod";
import { track } from "@acme/analytics";
import * as Sentry from "@sentry/nextjs";
import { write } from "@/lib/ai";
import { logRequest } from "@/lib/local";
export async function POST(req: Request) {
  await logRequest(req);
  const input = z.object({ q: z.string() }).parse(await req.json());
  track("start");
  Sentry.setTag("ip", req.headers.get("x-forwarded-for") ?? "");
  const out = await write(input.q);
  track(req.url);
  return NextResponse.json(out);
}
`,
};

describe("request handed to an external package before the paid call", () => {
  const r = scan(writeProject({ ...base, ...ROUTES }));

  for (const [file, marker] of [["app/api/hook/route.ts", "verify"], ["app/api/stripe/route.ts", "construct"], ["app/api/svix/route.ts", "svix"]]) {
    test(`${file}: BK001 is needs-review and points at the hand-off`, () => {
      const [f] = byEntry(r, "BK001", file);
      assert.ok(f, brief(r));
      assert.equal(f.tier, "needs-review", brief(r));
      assert.ok(reviewAt(f).includes(`${file}:${lineOf(ROUTES[file], marker)}`), JSON.stringify(f.review));
    });
  }

  test("the review line says the request goes to a package", () => {
    const [f] = byEntry(r, "BK001", "app/api/hook/route.ts");
    const x = f.review.find((y) => y.line === lineOf(ROUTES["app/api/hook/route.ts"], "verify"));
    assert.match(x.what, /@acme\/webhooks/);
    assert.match(x.what, /incoming request/);
  });

  test("BK002 on a signed-in path is needs-review too, at the hand-off", () => {
    assert.deepEqual(byEntry(r, "BK001", "app/api/signed/route.ts"), [], brief(r));
    const [f] = byEntry(r, "BK002", "app/api/signed/route.ts");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "needs-review");
    assert.ok(reviewAt(f).includes(`app/api/signed/route.ts:${lineOf(ROUTES["app/api/signed/route.ts"], "bot")}`));
  });

  test("a local function, request parsing, validation, an error reporter, unrelated package calls and calls after the paid call are not hand-offs", () => {
    const [f] = byEntry(r, "BK001", "app/api/plain/route.ts");
    assert.ok(f, brief(r));
    assert.equal(f.tier, "confirmed", JSON.stringify(f.review));
  });
});
