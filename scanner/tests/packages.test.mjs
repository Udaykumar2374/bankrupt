// The scanner works with packages installed and without. Where the missing packages
// matter, confidence drops and the skipped list says why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appDir, appNames, copyWithoutPackages, installedOrFail, linkPackages, scan, writeProject } from "./helpers.mjs";

// Findings must not depend on node_modules when every path can be traced from the
// source alone, which is true of the whole corpus.
const comparable = (r) => JSON.stringify({ findings: r.findings, inventory: r.inventory });

for (const set of ["leaky", "guarded"]) {
  for (const app of appNames) {
    test(`${set}/${app}: same findings with and without packages`, () => {
      installedOrFail(set, app);
      const withPkgs = scan(appDir(set, app));
      const without = scan(copyWithoutPackages(appDir(set, app)));
      assert.equal(comparable(without), comparable(withPkgs));
    });
  }
}

// A client whose type is known only from the SDK's own declarations: base.withOptions()
// returns an OpenAI client, which the source alone cannot show.
const wrappedClient = {
  "package.json": JSON.stringify({ name: "wrapped", type: "module", dependencies: { express: "5.3.0", openai: "7.73.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", strict: true, skipLibCheck: true } }),
  "src/client.ts": `import OpenAI from "openai";
const base = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
export const client = base.withOptions({ timeout: 20_000 });
`,
  "src/app.ts": `import express from "express";
import { client } from "./client.js";

export const app = express();
app.use(express.json());

app.post("/api/tagline", async (req, res) => {
  const out = await client.responses.create({
    model: "gpt-6-luna",
    input: String(req.body.product),
    max_output_tokens: 60,
  });
  res.json({ tagline: out.output_text });
});
`,
};

test("missing packages lower confidence and say so; installed packages trace end to end", () => {
  const without = scan(writeProject(wrappedClient));
  const f1 = without.findings.find((f) => f.rule === "BK001");
  assert.ok(f1, "BK001 reported without packages");
  assert.equal(f1.location.line, 8);
  assert.equal(f1.confidence, "likely");
  assert.equal(f1.tier, "needs-review");
  assert.ok(f1.review.some((x) => x.file === "src/app.ts" && x.line === 8 && /openai/.test(x.what)), JSON.stringify(f1.review));
  const note = without.skipped.find((s) => s.kind === "package-not-installed" && s.package === "openai");
  assert.ok(note, "skipped list names the missing package");
  assert.match(note.detail, /confidence/i);
  assert.ok(note.affects?.some((a) => a.file === "src/app.ts" && a.line === 8), "skipped entry points at the affected call");

  installedOrFail("leaky", "cvforge");
  const dir = writeProject(wrappedClient);
  linkPackages(dir, "cvforge");
  const withPkgs = scan(dir);
  const f2 = withPkgs.findings.find((f) => f.rule === "BK001");
  assert.ok(f2, "BK001 reported with packages");
  assert.equal(f2.confidence, "traced");
  assert.equal(f2.tier, "confirmed");
  assert.deepEqual(withPkgs.skipped.filter((s) => s.kind === "package-not-installed"), []);
});

test("no package.json and no node_modules still scans", () => {
  const dir = writeProject({
    "server.js": `const express = require("express");
const OpenAI = require("openai");
const app = express();
const openai = new OpenAI();
app.post("/ask", async (req, res) => {
  const r = await openai.chat.completions.create({ model: "gpt-6-luna", messages: req.body.messages });
  res.json(r);
});
app.listen(3000);
`,
  });
  const r = scan(dir);
  assert.equal(r.packages.installed, false);
  const rules = r.findings.map((f) => `${f.rule}:${f.location.line}`).sort();
  assert.deepEqual(rules, ["BK001:6", "BK005:6"]);
});
