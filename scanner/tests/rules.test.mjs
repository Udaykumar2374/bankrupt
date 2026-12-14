// Service, framework and guard patterns live in rules/, not in scanner code (S3, S8),
// and the scanner has no way to reach the network or an LLM (S12).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadRules } from "../src/rules.mjs";
import { repoRoot } from "./helpers.mjs";

const srcDir = join(repoRoot, "scanner", "src");
const sources = readdirSync(srcDir)
  .filter((f) => f.endsWith(".mjs"))
  .map((f) => ({ f, text: readFileSync(join(srcDir, f), "utf8") }));

test("every rules file loads and validates", () => {
  const rules = loadRules();
  assert.ok(rules.services.length >= 4, "openai, anthropic, ai-sdk, google-genai");
  for (const s of rules.services) assert.ok(s.calls.length > 0, s.service);
  assert.ok(rules.auth.length >= 8);
  assert.ok(rules.rateLimit.length >= 4);
  assert.ok(rules.models.length > 0);
});

test("S4: the required AI SDK calls are covered by rules", () => {
  const ids = new Set(loadRules().services.flatMap((s) => s.calls.map((c) => `${s.service}:${c.id}`)));
  for (const want of [
    "openai:responses.create", "openai:chat.completions.create", "openai:embeddings.create", "openai:images.generate",
    "anthropic:messages.create", "anthropic:messages.stream",
    "ai-sdk:generateText", "ai-sdk:streamText", "ai-sdk:generateObject", "ai-sdk:streamObject", "ai-sdk:embed",
    "ai-sdk:embedMany", "ai-sdk:ToolLoopAgent.generate", "ai-sdk:ToolLoopAgent.stream", "ai-sdk:WorkflowAgent.generate",
    "ai-sdk:WorkflowAgent.stream",
    "google-genai:interactions.create", "google-genai:models.generateContent", "google-genai:models.generateContentStream",
  ]) {
    assert.ok(ids.has(want), `${want} missing`);
  }
});

test("scanner code names no package: every module name comes from rules/", () => {
  const rules = loadRules();
  const modules = new Set(rules.allModules());
  assert.ok(modules.has("openai") && modules.has("@upstash/ratelimit") && modules.has("express"));
  for (const { f, text } of sources) {
    for (const m of modules) {
      if (m === "typescript") continue;
      assert.ok(!text.includes(`"${m}"`) && !text.includes(`'${m}'`), `${f} hard-codes "${m}"`);
    }
  }
});

test("no network, no child processes, no LLM: only node:fs, node:path, node:url, node:module, node:crypto and typescript", () => {
  for (const { f, text } of sources) {
    // Static imports/re-exports at the start of a line, and dynamic import("...").
    const specs = /^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/gm;
    for (const m of text.matchAll(specs)) {
      const spec = m[1] ?? m[2] ?? m[3];
      const ok = spec.startsWith(".") || ["node:fs", "node:path", "node:url", "node:module", "node:crypto", "typescript"].includes(spec);
      assert.ok(ok, `${f} imports ${spec}`);
    }
    assert.ok(!/\bfetch\s*\(/.test(text), `${f} calls fetch`);
    assert.ok(!/require\s*\(/.test(text), `${f} uses require`);
  }
  const parserUsers = sources.filter(({ text }) => /from\s+["']typescript["']/.test(text)).map((s) => s.f);
  assert.deepEqual(parserUsers, ["parser.mjs"], "only parser.mjs may import the TypeScript compiler");
});
