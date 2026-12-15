// Builds skills/bankrupt/scripts/ (P1, P4): the scanner, rules/ and prices/ in the same layout
// as the repo, plus TypeScript 6.0.3 with its lib files in vendor/, so the skill needs no
// install step and no network. The only change to a copied file: parser.mjs imports the
// vendored compiler by path. Run: npm run build:skill (from scanner/).
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
export const bundleRoot = join(repo, "skills", "bankrupt", "scripts");
// [from, to], both relative: the scanner's own src/../../rules lookups still work.
export const SOURCES = [["scanner/src", "scanner/src"], ["scanner/bin", "scanner/bin"], ["rules", "rules"], ["prices", "prices"]];
const TS_IMPORT = 'import ts from "typescript";';
// .cjs, so an ESM package.json above the skill folder cannot change how it loads.
const TS_PATH = 'import ts from "../../vendor/typescript/lib/typescript.cjs";';

// The text a bundled copy of `file` must hold. Line endings are normalised to LF.
export function expected(file) {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  if (!file.replace(/\\/g, "/").endsWith("scanner/src/parser.mjs")) return text;
  if (!text.includes(TS_IMPORT)) throw new Error("parser.mjs no longer imports typescript as expected");
  return text.replace(TS_IMPORT, TS_PATH);
}

function build() {
  for (const [, to] of SOURCES) rmSync(join(bundleRoot, to), { recursive: true, force: true });
  rmSync(join(bundleRoot, "vendor"), { recursive: true, force: true });
  for (const [from, to] of SOURCES) {
    for (const rel of readdirSync(join(repo, from), { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath ?? d.path, d.name))) {
      const dest = join(bundleRoot, to, rel.slice(join(repo, from).length + 1));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, expected(rel));
    }
  }
  const ts = join(repo, "scanner", "node_modules", "typescript");
  const pkg = JSON.parse(readFileSync(join(ts, "package.json"), "utf8"));
  if (pkg.version !== "6.0.3") throw new Error(`expected typescript 6.0.3 in scanner/node_modules, found ${pkg.version}: run npm ci in scanner/`);
  const out = join(bundleRoot, "vendor", "typescript");
  mkdirSync(join(out, "lib"), { recursive: true });
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ name: "typescript", version: pkg.version, license: pkg.license, type: "commonjs", note: "lib/typescript.js from typescript@6.0.3, renamed .cjs; the lib.*.d.ts files it loads by default." }, null, 2)}\n`);
  copyFileSync(join(ts, "LICENSE.txt"), join(out, "LICENSE.txt"));
  copyFileSync(join(ts, "ThirdPartyNoticeText.txt"), join(out, "ThirdPartyNoticeText.txt"));
  copyFileSync(join(ts, "lib", "typescript.js"), join(out, "lib", "typescript.cjs"));
  for (const f of readdirSync(join(ts, "lib")).filter((f) => /^lib\..*\.d\.ts$/.test(f))) copyFileSync(join(ts, "lib", f), join(out, "lib", f));
  writeFileSync(join(bundleRoot, "bankrupt.mjs"), `#!/usr/bin/env node
// The skill's entry point: the bundled scanner (see scanner/build-skill.mjs in the repo).
// The version is checked before the scanner loads: on an older Node it would fail with an error that names no cause.
const major = Number(process.versions.node.split(".")[0]);
if (major < 20) {
  process.stderr.write(\`bankrupt: needs Node.js 20 or later; this is Node.js \${process.versions.node}. Install a current Node.js (https://nodejs.org) and run again.\\n\`);
  process.exit(2);
}
import("./scanner/bin/bankrupt.mjs");
`);
  cpSync(join(repo, "LICENSE"), join(bundleRoot, "LICENSE"));
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  build();
  process.stdout.write(`built ${bundleRoot}\n`);
}
