// Which files are scanned, which are reported as skipped, and project settings.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";

export const toPosix = (p) => p.split(sep).join("/");

// Walk the project in a fixed order (S12): names sorted by code unit, symlinks not followed.
export function discoverFiles(root, languages, { maxFiles, maxFileBytes }) {
  const supported = new Set(languages.supported);
  const ignore = new Set(languages.ignore_dirs);
  const ignoreFiles = (languages.ignore_files ?? []).map(globToRegExp);
  const isDeclaration = (f) => languages.declaration_suffixes.some((s) => f.endsWith(s));
  const code = [];
  const declarations = [];
  const unsupported = [];
  const tooLarge = [];
  const unreadable = [];
  let ignoredFiles = 0;

  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (dir === root) throw e;
      unreadable.push({ file: toPosix(relative(root, dir)), code: e.code ?? "error" });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of entries) {
      const abs = join(dir, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (!ignore.has(d.name) && !d.name.startsWith(".")) visit(abs);
        continue;
      }
      if (!d.isFile()) continue;
      const rel = toPosix(relative(root, abs));
      const ext = extname(d.name).toLowerCase();
      if (ignoreFiles.some((re) => re.test(rel))) {
        if (supported.has(ext)) ignoredFiles++;
        continue;
      }
      if (isDeclaration(d.name)) declarations.push(abs);
      else if (supported.has(ext)) {
        if (statSync(abs).size > maxFileBytes) tooLarge.push(rel);
        else code.push(abs);
      } else if (languages.unsupported_code[ext]) unsupported.push({ file: rel, language: languages.unsupported_code[ext] });
    }
  };
  visit(root);

  const scanned = code.slice(0, maxFiles);
  return { scanned, notScanned: code.length - scanned.length, declarations, unsupported, tooLarge, ignoredFiles, unreadable };
}

// "**/*.test.*" -> RegExp over a project-relative path: ** spans folders, * stays in one.
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      re += ".*";
      i += 1;
    } else if (glob[i] === "*") re += "[^/]*";
    else re += glob[i].replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// A settings file as text: a UTF-8 byte order mark is dropped, and UTF-16 LE (as Windows editors save it) is read.
export function readText(p) {
  const b = readFileSync(p);
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString("utf16le");
  return b.toString("utf8").replace(/^\ufeff/, "");
}

export function readPackageJson(root) {
  const p = join(root, "package.json");
  if (!existsSync(p)) return { name: basename(root), dependencies: new Set(), found: false };
  try {
    const pkg = JSON.parse(readText(p));
    const deps = new Set([pkg.dependencies, pkg.devDependencies, pkg.peerDependencies].flatMap((d) => Object.keys(d ?? {})));
    return { name: typeof pkg.name === "string" && pkg.name ? pkg.name : basename(root), dependencies: deps, found: true };
  } catch {
    return { name: basename(root), dependencies: new Set(), found: false, error: "package.json is not valid JSON" };
  }
}

// ---------- the workspace (monorepo) the scan root belongs to ----------
// pnpm-workspace.yaml "packages:", or package.json "workspaces" (npm, yarn, bun). Looked for in the
// root and up to 5 folders above it, stopping at a git repository's top folder. It counts only when
// the root is the workspace folder or one of its packages, so an unrelated parent folder is ignored.
// -> null | { dir, packages: Map(name -> { dir, pkg }) }
export function findWorkspace(root) {
  let dir = root;
  for (let up = 0; up <= 5; up++) {
    const globs = workspaceGlobs(dir);
    if (globs) {
      const packages = new Map();
      const dirs = expandGlobs(dir, globs);
      for (const d of dirs) {
        const pkg = readJsonFile(join(d, "package.json"));
        if (typeof pkg?.name === "string" && pkg.name && !packages.has(pkg.name)) packages.set(pkg.name, { dir: d, pkg });
      }
      if (dir === root || dirs.includes(root)) return { dir, packages };
      return null;
    }
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

const readJsonFile = (p) => {
  try {
    return JSON.parse(readText(p));
  } catch {
    return null;
  }
};

function workspaceGlobs(dir) {
  const yaml = join(dir, "pnpm-workspace.yaml");
  if (existsSync(yaml)) {
    // shortcut: reads the list under a top-level "packages:" key, as a block list or a one-line flow list ([a, b]).
    const out = [];
    let inPackages = false;
    const unquote = (x) => x.replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
    for (const line of readText(yaml).split(/\r?\n/)) {
      const flow = /^packages:\s*\[(.*)\]\s*(#.*)?$/.exec(line);
      if (flow) out.push(...flow[1].split(",").map(unquote).filter(Boolean));
      else if (/^packages:\s*(#.*)?$/.test(line)) inPackages = true;
      else if (inPackages && /^\s+-\s*/.test(line)) out.push(line.replace(/^\s+-\s*/, "").replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, ""));
      else if (inPackages && /^\S/.test(line)) inPackages = false;
    }
    return out;
  }
  const ws = readJsonFile(join(dir, "package.json"))?.workspaces;
  const list = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : null;
  return list ? list.filter((x) => typeof x === "string") : null;
}

// "apps/*", "packages/**", "tools/cli", "!packages/legacy" -> package folders, sorted.
function expandGlobs(base, globs) {
  const found = new Set();
  const neg = globs.filter((g) => g.startsWith("!")).map((g) => globToRegExp(g.slice(1).replace(/\/$/, "")));
  for (const g of globs.filter((x) => !x.startsWith("!"))) {
    const parts = g.replace(/^\.\//, "").replace(/\/$/, "").split("/");
    const go = (dir, i, rel) => {
      if (i === parts.length) {
        if (existsSync(join(dir, "package.json"))) found.add(rel);
        return;
      }
      const p = parts[i];
      if (p === "**") {
        go(dir, i + 1, rel); // zero folders
        for (const d of subdirs(dir)) go(join(dir, d), i, rel ? `${rel}/${d}` : d);
      } else if (p.includes("*")) {
        const re = globToRegExp(p);
        for (const d of subdirs(dir)) if (re.test(d)) go(join(dir, d), i + 1, rel ? `${rel}/${d}` : d);
      } else if (existsSync(join(dir, p))) go(join(dir, p), i + 1, rel ? `${rel}/${p}` : p);
    };
    go(base, 0, "");
  }
  return [...found].filter((rel) => !neg.some((re) => re.test(rel))).sort().map((rel) => (rel ? join(base, rel) : base));
}
const subdirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "node_modules" && !d.name.startsWith(".")).map((d) => d.name).sort();
  } catch {
    return [];
  }
};

// Where a workspace package's own source is, for each name it can be imported by:
// "name" and "name/sub" -> a source file. Built output (dist/, build/, lib/) is mapped back to src/.
// shortcut: built paths are mapped by folder name and extension; a build that renames files is missed.
const SRC_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const isSource = (f) => SRC_EXT.some((e) => f.endsWith(e)) && !/\.d\.[cm]?ts$/.test(f);
function sourceFor(dir, target) {
  if (typeof target !== "string") return null;
  const t = target.replace(/^\.\//, "");
  if (isSource(t) && !/^(dist|build|lib|out)\//.test(t) && existsSync(join(dir, t))) return join(dir, t);
  const stem = t.replace(/\.d\.[cm]?ts$|\.[cm]?[jt]sx?$/, "");
  const rest = stem.replace(/^(dist|build|lib|out)\/((esm|cjs|es|types)\/)?/, "");
  for (const s of [`src/${rest}`, rest, `src/${rest}/index`, `${rest}/index`]) {
    for (const e of SRC_EXT.slice(0, 6)) if (existsSync(join(dir, s + e))) return join(dir, s + e);
  }
  return null;
}
// Every string target of an exports entry: { types, import, default }, nested conditions, arrays.
const targets = (v) => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(targets) : v && typeof v === "object" ? Object.values(v).flatMap(targets) : []);
export function workspaceSources({ dir, pkg }) {
  const out = new Map();
  const ex = pkg.exports;
  const entries = typeof ex === "string" || Array.isArray(ex) ? [[".", ex]]
    : ex && typeof ex === "object" ? (Object.keys(ex).some((k) => k.startsWith(".")) ? Object.entries(ex) : [[".", ex]]) : [];
  for (const [sub, v] of entries) {
    if (sub.includes("*") || sub === "./package.json") continue;
    const file = targets(v).map((t) => sourceFor(dir, t)).find(Boolean);
    if (file) out.set(sub === "." ? "" : sub.replace(/^\.\//, ""), file);
  }
  if (!out.has("")) {
    const file = [pkg.source, pkg.types, pkg.typings, pkg.module, pkg.main, "src/index.ts", "src/index.tsx", "index.ts", "src/index.js", "index.js"].map((t) => sourceFor(dir, t)).find(Boolean);
    if (file) out.set("", file);
  }
  return out;
}

// "decided_by" on a review decision: "user" (the owner answered a question) or "agent". Optional.
const decidedBy = (e, where, problems) => {
  if (e?.decided_by === undefined) return {};
  if (e.decided_by === "user" || e.decided_by === "agent") return { decided_by: e.decided_by };
  problems.push(`.bankrupt.json ${where} decided_by must be "user" or "agent"`);
  return {};
};

const CONFIG_KEYS = ["entries", "endpoints", "guards", "usage", "plans", "model", "accepted", "not_guards", "user_pays", "reachable", "unreachable"];

// .bankrupt.json is user input: validate it, report problems, never throw.
export function readConfig(root) {
  const p = join(root, ".bankrupt.json");
  const out = { entries: [], endpoints: {}, guards: [], usage: {}, plans: [], model: null, accepted: [], notGuards: [], userPays: [], reachable: [], unreachable: [], problems: [] };
  if (!existsSync(p)) return out;
  let cfg;
  try {
    cfg = JSON.parse(readText(p));
  } catch (e) {
    out.problems.push(`.bankrupt.json is not valid JSON: ${e.message}`);
    return out;
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    out.problems.push(".bankrupt.json must be an object: { ... }; nothing in it was read");
    return out;
  }
  for (const k of Object.keys(cfg)) if (!CONFIG_KEYS.includes(k)) out.problems.push(`.bankrupt.json has an unknown key "${k}"; the keys are ${CONFIG_KEYS.join(", ")}`);
  for (const [i, e] of (Array.isArray(cfg.entries) ? cfg.entries : []).entries()) {
    if (e && typeof e.file === "string" && typeof e.export === "string" && !e.file.includes("..")) {
      out.entries.push({ file: toPosix(e.file), export: e.export, kind: typeof e.kind === "string" ? e.kind : "config" });
    } else {
      out.problems.push(`.bankrupt.json entries[${i}] needs "file" and "export" inside the project`);
    }
  }
  // "endpoints": { "LMSTUDIO_BASE_PATH": "local", "src/llm.js": "billed" }: an env var or the client's file.
  // Or { "value": "local", "decided_by": "user" }.
  for (const [k, v] of Object.entries(cfg.endpoints && typeof cfg.endpoints === "object" ? cfg.endpoints : {})) {
    const value = v && typeof v === "object" ? v.value : v;
    if (value === "local" || value === "billed") {
      out.endpoints[toPosix(k)] = value;
      decidedBy(v, `endpoints.${k}`, out.problems);
    } else out.problems.push(`.bankrupt.json endpoints.${k} must be "local" or "billed"`);
  }
  // "guards": [{ "function": "lib/auth.ts#requireUser", "type": "auth" }, { "function": "@acme/limits#check", "type": "rate" }]
  for (const [i, g] of (Array.isArray(cfg.guards) ? cfg.guards : []).entries()) {
    const fn = typeof g?.function === "string" ? g.function : "";
    const hash = fn.lastIndexOf("#");
    // "ip-rate": a limit keyed by IP address only, a partial guard (BK002 one level lower).
    // "operator": refuses everyone without the operator's secret (a cron or webhook secret): no BK001 or BK002.
    if (hash > 0 && hash < fn.length - 1 && !fn.includes("..") && ["auth", "rate", "ip-rate", "operator"].includes(g.type)) {
      out.guards.push({ file: toPosix(fn.slice(0, hash)), name: fn.slice(hash + 1), type: g.type, text: fn, ...decidedBy(g, `guards[${i}]`, out.problems) });
    } else {
      out.problems.push(`.bankrupt.json guards[${i}] needs "function" as "file#name" or "package#name" and "type" as "auth", "rate", "ip-rate" or "operator"`);
    }
  }
  // "usage": { "typical_per_day": 5, "heavy_per_day": 100, "input_tokens": 1000, "typical_output_tokens": 500, "calls_per_second": 1 }
  const USAGE = ["typical_per_day", "heavy_per_day", "input_tokens", "typical_output_tokens", "calls_per_second"];
  for (const [k, v] of Object.entries(cfg.usage && typeof cfg.usage === "object" ? cfg.usage : {})) {
    // A range keeps the arithmetic finite: far smaller or larger figures are typing mistakes.
    if (USAGE.includes(k) && typeof v === "number" && v >= 1e-6 && v <= 1e9) out.usage[k] = v;
    else out.problems.push(`.bankrupt.json usage.${k}: the keys are ${USAGE.join(", ")}, each a number from 0.000001 to 1,000,000,000`);
  }
  // "plans": [{ "name": "Pro", "price": 19 }]: what a user pays per month, in USD.
  for (const [i, pl] of (Array.isArray(cfg.plans) ? cfg.plans : []).entries()) {
    if (typeof pl?.name === "string" && pl.name && typeof pl.price === "number" && Number.isFinite(pl.price) && pl.price >= 0) out.plans.push({ name: pl.name, price: pl.price });
    else out.problems.push(`.bankrupt.json plans[${i}] needs "name" and "price" (USD per month, 0 or more)`);
  }
  // "model": "claude-sonnet-5-5": the model to price a call at when the code does not say which.
  if (cfg.model !== undefined) {
    if (typeof cfg.model === "string" && cfg.model.trim()) out.model = cfg.model.trim();
    else out.problems.push(`.bankrupt.json model must be a model id such as "gpt-6-luna" or "openai/gpt-6-luna"`);
  }
  // "accepted": [{ "rule": "BK002", "at": "app/api/chat/route.ts:41", "route": "/api/chat", "reason": "..." }] (R7); route is optional.
  for (const [i, a] of (Array.isArray(cfg.accepted) ? cfg.accepted : []).entries()) {
    if (/^BK\d{3}$/.test(a?.rule ?? "") && /^[^\s].*:\d+$/.test(typeof a.at === "string" ? a.at : "") && typeof a.reason === "string" && a.reason.trim() && (a.route === undefined || typeof a.route === "string")) {
      out.accepted.push({ rule: a.rule, at: toPosix(a.at), route: a.route ?? null, reason: a.reason.trim(), ...decidedBy(a, `accepted[${i}]`, out.problems) });
    } else out.problems.push(`.bankrupt.json accepted[${i}] needs "rule" (such as "BK002"), "at" ("file:line") and "reason"; "route" is optional`);
  }
  // "not_guards": [{ "ref": "lib/db.ts#getUser" or "app/api/x/route.ts:12", "reason": "..." }]: review items found not to be guards (R9).
  // "reachable" / "unreachable": [{ "ref": ..., "reason": "..." }]: whether users can trigger the paid calls of a
  // review item no entry point reaches (or of one unlinked call, by its "file:line"). "reachable" also names the
  // "route" that reaches them ("file#export", the entry's "file:line", or the route as the report shows it); the
  // scanner then checks that route. Without a route the scan stays incomplete.
  // "user_pays": [{ "ref": ..., "reason": "..." }]: a who-pays review item (or a paid call's "file:line") whose API key
  // is the user's own: its findings are not the owner's cost and are listed apart, as accepted.
  for (const [key, list] of [["not_guards", out.notGuards], ["user_pays", out.userPays], ["reachable", out.reachable], ["unreachable", out.unreachable]]) {
    if (cfg[key] !== undefined && !Array.isArray(cfg[key])) out.problems.push(`.bankrupt.json ${key} must be a list of { "ref", "reason" }`);
    for (const [i, n] of (Array.isArray(cfg[key]) ? cfg[key] : []).entries()) {
      if (typeof n?.ref === "string" && n.ref.trim() && typeof n.reason === "string" && n.reason.trim()) {
        const route = key === "reachable" && typeof n.route === "string" && n.route.trim() ? toPosix(n.route.trim()) : null;
        if (key === "reachable" && n.route !== undefined && !route) out.problems.push(`.bankrupt.json reachable[${i}] route must name an entry point: "file#export", "file:line" or a route such as "/api/chat"`);
        list.push({ ref: toPosix(n.ref.trim()), route, reason: n.reason.trim(), ...decidedBy(n, `${key}[${i}]`, out.problems) });
      }
      else out.problems.push(`.bankrupt.json ${key}[${i}] needs "ref" (a review item's ref, "file#name" or "file:line") and "reason"`);
    }
  }
  // Two answers to one question: the scan cannot tell which is meant, so it says so.
  const both = (a, b, an, bn) => {
    for (const r of new Set(a.filter((x) => b.includes(x)))) out.problems.push(`.bankrupt.json lists ${r} in both "${an}" and "${bn}"; remove the wrong one`);
  };
  both(out.guards.map((g) => g.text), out.notGuards.map((n) => n.ref), "guards", "not_guards");
  both(out.reachable.map((n) => n.ref), out.unreachable.map((n) => n.ref), "reachable", "unreachable");
  return out;
}
