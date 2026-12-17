// P1, P4: the scanner, the TypeScript 6 compiler, rules/ and prices/ are bundled into
// skills/bankrupt/scripts/, so the skill runs with no install step and no network.
// The bundle must be current (npm run build:skill) and give the same output as the repo.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { SOURCES, bundleRoot, expected } from "../build-skill.mjs";
import { appDir, binPath, repoRoot, tempDir } from "./helpers.mjs";

const files = (dir) => readdirSync(dir, { recursive: true }).map((f) => join(dir, f)).filter((f) => statSync(f).isFile());
const entry = join(bundleRoot, "bankrupt.mjs");
const run = (bin, args) => execFileSync(process.execPath, [bin, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });

describe("the bundle in skills/bankrupt/scripts", () => {
  test("is current: every scanner, rule and price file matches the repo", () => {
    for (const [from, to] of SOURCES) {
      for (const f of files(join(repoRoot, from))) {
        const copy = join(bundleRoot, to, relative(join(repoRoot, from), f));
        assert.ok(existsSync(copy), `${copy} is missing: run npm run build:skill in scanner/`);
        assert.equal(readFileSync(copy, "utf8").replace(/\r\n/g, "\n"), expected(f), `${copy} is out of date: run npm run build:skill in scanner/`);
      }
    }
  });

  test("holds TypeScript 6.0.3 with its lib files, and no native binaries", () => {
    const pkg = JSON.parse(readFileSync(join(bundleRoot, "vendor", "typescript", "package.json"), "utf8"));
    assert.equal(pkg.version, "6.0.3");
    assert.ok(existsSync(join(bundleRoot, "vendor", "typescript", "lib", "lib.es2022.full.d.ts")));
    assert.deepEqual(files(bundleRoot).filter((f) => /\.(node|exe|dll|so|dylib)$/.test(f)), []);
  });

  test("gives byte-identical output to the repo scanner", () => {
    for (const app of ["quill", "ticketdesk"]) {
      const dir = appDir("leaky", app);
      const args = [dir, "--json", "--date", "2026-12-12"];
      assert.equal(run(entry, args), run(binPath, args), `${app}: JSON differs`);
      assert.equal(run(entry, [dir, "--date", "2026-12-12"]), run(binPath, [dir, "--date", "2026-12-12"]), `${app}: text differs`);
    }
  });

  // The skills installer skips a SKILL.md whose YAML does not parse (found in the first real install).
  test("SKILL.md frontmatter: name matches the folder, and no plain value holds ': ' or ' #'", () => {
    const text = readFileSync(join(bundleRoot, "..", "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
    const fm = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    assert.ok(fm, "frontmatter between --- lines");
    const fields = Object.fromEntries(fm.split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]));
    assert.equal(fields.name, "bankrupt");
    assert.ok(fields.description, "description");
    for (const [k, v] of Object.entries(fields)) {
      if (/^".*"$/.test(v)) assert.ok(!v.slice(1, -1).includes('"'), `${k}: a quote inside a quoted value`);
      else assert.ok(!/: | #/.test(v), `${k}: quote this value, it holds ': ' or ' #'`);
    }
  });

  // The skill's text must teach the rules, not the answers of the apps it was tested on (A to M):
  // app A became a non-blind test of the review step once its answers were in references/review.md.
  test("SKILL.md and the references name nothing taken from the test apps", () => {
    // Names from the test apps, as [length, first 16 hex digits of their SHA-256], so this file does not name them.
    const TEST_APP_NAMES = [
      [23, "71ca8292f29ca0a1"], [18, "df62e680e8c29df3"], [10, "a8ff1f3de81cf2dd"], [5, "1cfefc04bded5e78"], [16, "75371b2d21b6a476"], [15, "b9e1d36722cdbe51"],
      [21, "ea94b4d2e9e9c50d"], [10, "9177b686ece0eb87"], [19, "78c94a2fc16456f4"], [23, "93f8d53f5dd022b5"], [14, "2ee96c3aa1cc9611"], [20, "760ad694fa93a561"],
      [16, "182fb7ee046a4abf"], [9, "8f98b18f62dbbb4c"], [19, "3907b847baa7099d"], [16, "11bffbd1587de709"], [13, "ba361e46b2fa352d"], [16, "5775dd220e9704bf"],
      [16, "64598ab3cc6180da"], [15, "f0e281e0d5743388"], [10, "22c8ea1becfe7e52"], [12, "e81baf7bd29f0690"], [10, "3205757c5e149b0a"],
    ];
    const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
    const dir = join(bundleRoot, "..");
    const docs = [join(dir, "SKILL.md"), ...readdirSync(join(dir, "references")).map((f) => join(dir, "references", f))];
    for (const f of docs) {
      const text = readFileSync(f, "utf8");
      for (const [len, h] of TEST_APP_NAMES) {
        for (let i = 0; i + len <= text.length; i++) assert.notEqual(hash(text.slice(i, i + len)), h, `${relative(dir, f)} names something taken from a test app, at offset ${i}`);
      }
    }
  });

  // Portability (P1): ${CLAUDE_SKILL_DIR} and $ARGUMENTS are filled in by Claude Code only. In any
  // other agent the text must still say where the scanner is and how to read the arguments.
  test("SKILL.md works when no agent fills in ${CLAUDE_SKILL_DIR} or $ARGUMENTS", () => {
    const body = readFileSync(join(bundleRoot, "..", "SKILL.md"), "utf8").replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "");
    assert.match(body, /scripts\/bankrupt\.mjs/);
    assert.match(body, /folder (that holds|holding) this SKILL\.md/);
    assert.match(body, /placeholder/, "says what to do when ${CLAUDE_SKILL_DIR} is left as text");
    assert.doesNotMatch(body, /\bBash tool\b(?! \()/, "names the shell tool in a way other agents understand");
    for (const line of body.split("\n").filter((l) => l.includes("$ARGUMENTS"))) assert.match(line, /if your agent|request/i, line);
  });

  // Reachability review: callers are traced within a bound to name the route; what stays unsure goes to the owner.
  test("the skill follows references for reachability items and asks the owner about what stays unsure", () => {
    const dir = join(bundleRoot, "..");
    const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
    const review = readFileSync(join(dir, "references", "review.md"), "utf8");
    assert.match(review, /at most 4 steps and 10 files read/);
    assert.match(review, /"route": "<route>"/);
    assert.match(review, /reachab/i);
    for (const text of [skill, review]) {
      assert.match(text, /<route> \/ no \/ skip/);
      assert.match(text, /"decided_by": "user"/);
      assert.match(text, /[Ss]kipped items stay open/);
    }
  });

  test("runs from a copy with no node_modules anywhere above it, inside an ESM project", () => {
    const home = tempDir();
    writeFileSync(join(home, "package.json"), JSON.stringify({ type: "module" }));
    const copy = join(home, ".claude", "skills", "bankrupt", "scripts");
    cpSync(bundleRoot, copy, { recursive: true });
    const dir = appDir("leaky", "quill");
    const args = [dir, "--json", "--date", "2026-12-12"];
    assert.equal(run(join(copy, "bankrupt.mjs"), args), run(binPath, args));
  });
});
