// npm test: every tests/*.test.mjs, one file at a time. The files are listed here because
// Node 20's test runner takes "tests/*.test.mjs" as a literal path (globs came in Node 21).
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => `tests/${f}`);
if (!files.length) throw new Error(`no tests/*.test.mjs in ${dir}`);
const r = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...process.argv.slice(2), ...files], { stdio: "inherit", cwd: fileURLToPath(new URL("..", import.meta.url)) });
process.exit(r.status ?? 1);
