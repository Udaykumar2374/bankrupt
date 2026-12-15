#!/usr/bin/env node
// bankrupt [scan] <dir> [--json] [--explain [<finding>]] [--review] [--out <file>] [--html <file>] [--date YYYY-MM-DD]
import { writeFileSync } from "node:fs";
import { toHTML, toJSON, toReview, toText } from "../src/report.mjs";
import { VERSION, scan } from "../src/scan.mjs";

const USAGE = "usage: bankrupt [scan] <dir> [--json] [--explain [<finding>]] [--review] [--out <file>] [--html <file>] [--date YYYY-MM-DD]\n" +
  "  --explain: the full arithmetic, every assumption, the review details and what was skipped\n" +
  "  --explain F3 (or 3, or BK003): one finding; --explain R2: one review item\n" +
  "  --html <file>: also write the report as one self-contained web page\n" +
  "  --review: each review item with its ref and the lines to read, for the agent's review\n" +
  "  --date: price at that day's prices; default today\n" +
  "  --version: print the version";
const args = process.argv.slice(2);
if (args[0] === "scan") args.shift();
let json = false;
let outFile = null;
let htmlFile = null;
let date;
let explain = null;
let review = false;
const dirs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--json") json = true;
  else if (args[i] === "--out") outFile = args[++i];
  else if (args[i] === "--html") htmlFile = args[++i];
  else if (args[i] === "--explain") explain = /^(F?\d+|BK\d{3}|R\d+)$/i.test(args[i + 1] ?? "") ? args[++i] : "all";
  else if (args[i] === "--review") review = true;
  else if (args[i] === "--date") {
    date = args[++i];
    if (!realDay(date)) fail("--date needs a real day as YYYY-MM-DD");
  }
  else if (args[i] === "--version" || args[i] === "-v") {
    process.stdout.write(`bankrupt ${VERSION}\n`);
    process.exit(0);
  }
  else if (args[i] === "-h" || args[i] === "--help") {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  } else if (args[i].startsWith("-")) fail(`unknown option ${args[i]}`);
  else dirs.push(args[i]);
}
if (dirs.length !== 1 || outFile === undefined || htmlFile === undefined) fail(USAGE);

let report;
try {
  report = scan(dirs[0], { date });
} catch (e) {
  fail(e.message);
}
let text;
try {
  text = json ? toJSON(report) : review ? toReview(report) : toText(report, { explain });
} catch (e) {
  fail(e.message);
}
// The page shows the checksum of this run's text report: the one printed, or the default one when --json, --review or --explain is printed.
const page = htmlFile && toHTML(report, json || review || explain ? toText(report) : text);
for (const [file, body] of [[outFile, text], [htmlFile, page]]) {
  if (!file) continue;
  try {
    writeFileSync(file, body);
  } catch (e) {
    fail(`cannot write ${file}: ${e.code === "ENOENT" ? "its folder does not exist" : e.message}`);
  }
}
if (!outFile) process.stdout.write(text);

// Date rolls 2026-02-30 over to March 2, so the day must come back as the same text.
function realDay(d) {
  const t = Date.parse(`${d}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(d ?? "") && !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
}

function fail(msg) {
  process.stderr.write(`bankrupt: ${msg}\n`);
  process.exit(2);
}
