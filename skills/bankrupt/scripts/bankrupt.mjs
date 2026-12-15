#!/usr/bin/env node
// The skill's entry point: the bundled scanner (see scanner/build-skill.mjs in the repo).
// The version is checked before the scanner loads: on an older Node it would fail with an error that names no cause.
const major = Number(process.versions.node.split(".")[0]);
if (major < 20) {
  process.stderr.write(`bankrupt: needs Node.js 20 or later; this is Node.js ${process.versions.node}. Install a current Node.js (https://nodejs.org) and run again.\n`);
  process.exit(2);
}
import("./scanner/bin/bankrupt.mjs");
