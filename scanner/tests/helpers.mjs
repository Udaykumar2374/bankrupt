// Shared test helpers. Tests drive the scanner through its public entry points only:
// scan() for in-process runs and bin/bankrupt.mjs for whole-process runs.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scan as scanAt } from "../src/scan.mjs";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const corpusRoot = join(repoRoot, "corpus");
export const binPath = join(repoRoot, "scanner", "bin", "bankrupt.mjs");
export const labels = JSON.parse(readFileSync(join(corpusRoot, "labels.json"), "utf8"));
export const appNames = labels.apps.map((a) => a.name);

export const appDir = (set, app) => join(corpusRoot, set, app);

const temps = [];
process.on("exit", () => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

export function tempDir(prefix = "bankrupt-test-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

// Copy an app's source without node_modules: the "packages not installed" case.
export function copyWithoutPackages(src) {
  const dest = join(tempDir(), "app");
  cpSync(src, dest, { recursive: true, filter: (p) => !/[\\/]node_modules([\\/]|$)/.test(p) });
  return dest;
}

// Write a fixture project from { "relative/path": "contents" }; a null entry is left out.
export function writeProject(files, dest = join(tempDir(), "proj")) {
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) continue;
    const p = join(dest, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return dest;
}

// Give a fixture the installed packages of a corpus app, without copying them.
export function linkPackages(projectDir, fromApp) {
  const target = join(appDir("leaky", fromApp), "node_modules");
  if (!existsSync(target)) throw new Error(`corpus/leaky/${fromApp} is not installed; run npm install there`);
  symlinkSync(target, join(projectDir, "node_modules"), "junction");
}

export function installedOrFail(set, app) {
  if (!existsSync(join(appDir(set, app), "node_modules"))) {
    throw new Error(
      `corpus/${set}/${app}/node_modules is missing. The "packages installed" tests need it: run \`npm ci --ignore-scripts\` in corpus/${set}/${app}.`,
    );
  }
}

// Prices change on set dates and the report warns when they are old: a test that names no date is priced on a
// fixed day, so it gives the same answer next year.
export const scan = (root, opts = {}) => scanAt(root, { date: "2026-12-12", ...opts });

// The words of a default text report: the summary box's borders taken off and every run of spaces and line
// breaks made one space, so a test can match a sentence wherever the 80-column layout wrapped it.
export const words = (text) => text.replace(/[┌├└]─+[┐┤┘]|│/g, " ").replace(/\s+/g, " ");

// Finding helpers.
export const at = (loc) => `${loc.file}:${loc.line}`;
export const inScope = (f) => labels.scope.includes(f.rule);
// A leak with no entry (BK009: the browser calls the provider) matches a finding with no entry.
export const matchesLeak = (f, leak) => f.rule === leak.rule && at(f.location) === at(leak.location) &&
  (leak.entry ? Boolean(f.entry) && at(f.entry) === at(leak.entry) : !f.entry);

// Every line the scanner says it looked at: doors, paid calls, loops, guards (and their parts).
export function inventoryLines(report) {
  const out = new Set();
  const inv = report.inventory;
  for (const list of [inv.entries, inv.paid_calls, inv.loops, inv.guards]) {
    for (const item of list) {
      for (const k of ["location", "key_location", "config_location"]) if (item[k]) out.add(at(item[k]));
    }
  }
  return out;
}

// Every line a finding points at.
export function findingLines(f) {
  const lines = [f.location, f.entry, f.cap, f.limiter, f.proxy_guard, ...(f.calls ?? []), ...(f.path ?? [])];
  return new Set(lines.filter(Boolean).map(at));
}
