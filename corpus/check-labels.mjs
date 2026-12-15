// Checks corpus/labels.json against the corpus files. Not scanner code: it only
// verifies that every labelled file:line exists and contains its snippet.
// Run: node corpus/check-labels.mjs
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const labels = JSON.parse(readFileSync(join(root, "labels.json"), "utf8"));
const errors = [];

function checkLine(set, app, loc, what) {
  const path = join(root, set, app, loc.file);
  let lines;
  try {
    lines = readFileSync(path, "utf8").split(/\r?\n/);
  } catch {
    return errors.push(`${what}: missing file ${set}/${app}/${loc.file}`);
  }
  const text = lines[loc.line - 1] ?? "";
  if (!text.includes(loc.snippet)) {
    const found = lines.findIndex((l) => l.includes(loc.snippet)) + 1;
    errors.push(`${what}: ${set}/${app}/${loc.file}:${loc.line} lacks "${loc.snippet}"${found ? ` (found on line ${found})` : ""}`);
  }
}

for (const leak of labels.leaks) {
  for (const key of ["location", "entry", "cap", "limiter", "proxy_guard"]) {
    if (leak[key]) checkLine("leaky", leak.app, leak[key], `${leak.id}.${key}`);
  }
  for (const [i, call] of (leak.calls ?? []).entries()) checkLine("leaky", leak.app, call, `${leak.id}.calls[${i}]`);
  checkLine("guarded", leak.app, leak.guarded, `${leak.id}.guarded`);
}
for (const nf of labels.non_findings) checkLine(nf.set, nf.app, nf.location, nf.id);

// Each rule in scope is planted at least twice at full confidence.
for (const rule of labels.scope) {
  const n = labels.leaks.filter((l) => l.rule === rule && l.confidence === "traced").length;
  if (n < 2) errors.push(`${rule}: only ${n} traced leak(s), need 2`);
}

// Every required case is labelled somewhere.
const used = new Set([...labels.leaks, ...labels.non_findings].flatMap((x) => x.cases));
for (const c of Object.keys(labels.required_cases)) if (!used.has(c)) errors.push(`required case not labelled: ${c}`);

// Each twin has the same files as its leaky app, and env files hold placeholders only.
// Installed packages and build output are not corpus files (see .gitignore).
const notCorpus = new Set(["node_modules", ".next", "dist", "next-env.d.ts", "tsconfig.tsbuildinfo"]);
const walk = (dir) =>
  readdirSync(dir)
    .filter((f) => !notCorpus.has(f))
    .flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
for (const { name } of labels.apps) {
  const files = (set) => walk(join(root, set, name)).map((p) => relative(join(root, set, name), p)).sort().join("\n");
  if (files("leaky") !== files("guarded")) errors.push(`${name}: leaky and guarded file lists differ`);
  for (const set of ["leaky", "guarded"]) {
    for (const line of readFileSync(join(root, set, name, ".env.example"), "utf8").split(/\r?\n/)) {
      const m = line.match(/^(\w*(KEY|SECRET|TOKEN)\w*)=(.*)$/);
      if (m && !m[3].includes("placeholder")) errors.push(`${set}/${name}/.env.example: ${m[1]} is not a placeholder`);
    }
  }
}

const counts = labels.scope.map((r) => `${r}=${labels.leaks.filter((l) => l.rule === r).length}`).join(" ");
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`ok: ${labels.leaks.length} leaks (${counts}), ${labels.non_findings.length} non-findings, ${labels.apps.length} apps`);
