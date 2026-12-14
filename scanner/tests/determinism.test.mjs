// Same code, same result (S12): five separate processes give byte-identical output,
// for the JSON and the text report, on every corpus app.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { appDir, appNames, binPath, installedOrFail } from "./helpers.mjs";

const run = promisify(execFile);
const RUNS = 5;

for (const set of ["leaky", "guarded"]) {
  for (const app of appNames) {
    test(`${set}/${app}: ${RUNS} runs give identical output`, async () => {
      installedOrFail(set, app);
      const dir = appDir(set, app);
      const jobs = [];
      for (let i = 0; i < RUNS; i++) {
        jobs.push(run(process.execPath, [binPath, dir, "--json"], { maxBuffer: 1 << 26 }));
        jobs.push(run(process.execPath, [binPath, dir], { maxBuffer: 1 << 26 }));
      }
      const outs = await Promise.all(jobs);
      const json = outs.filter((_, i) => i % 2 === 0).map((o) => o.stdout);
      const text = outs.filter((_, i) => i % 2 === 1).map((o) => o.stdout);
      for (let i = 1; i < RUNS; i++) {
        assert.equal(json[i], json[0], `JSON run ${i + 1} differs from run 1`);
        assert.equal(text[i], text[0], `text run ${i + 1} differs from run 1`);
      }
      assert.ok(JSON.parse(json[0]).findings, "JSON output parses");
      assert.ok(!json[0].includes(dir) && !json[0].includes(dir.replaceAll("\\", "/")), "no absolute paths in output");
    });
  }
}
