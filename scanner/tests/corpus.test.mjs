// The corpus test: every labelled leak is found exactly as labelled, no expected
// non-finding is reported, and the guarded twins are clean. Driven entirely by
// corpus/labels.json and run twice: with packages installed and without.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import {
  appDir, appNames, at, copyWithoutPackages, findingLines, inScope, installedOrFail, inventoryLines,
  labels, matchesLeak, scan,
} from "./helpers.mjs";

const SETS = ["leaky", "guarded"];
const MODES = ["packages installed", "packages not installed"];

test("labels.json is the one these tests were written for", () => {
  assert.deepEqual(labels.scope, ["BK001", "BK002", "BK003", "BK004", "BK005", "BK009"]);
  assert.equal(labels.leaks.length, 20);
  assert.equal(labels.non_findings.length, 21);
});

for (const mode of MODES) {
  describe(`corpus, ${mode}`, () => {
    const reports = {};

    before(() => {
      for (const set of SETS) {
        reports[set] = {};
        for (const app of appNames) {
          let dir = appDir(set, app);
          if (mode === "packages installed") installedOrFail(set, app);
          else dir = copyWithoutPackages(dir);
          reports[set][app] = scan(dir);
        }
      }
    });

    test("tiers: confirmed means traced with nothing to review; needs-review always says what to look at", () => {
      for (const set of SETS) {
        for (const app of appNames) {
          for (const f of reports[set][app].findings) {
            const where = `${set}/${app} ${f.rule} ${at(f.location)}`;
            if (f.tier === "confirmed") assert.ok(f.confidence === "traced" && f.review.length === 0, where);
            else assert.ok(f.tier === "needs-review" && f.review.length > 0, where);
          }
        }
      }
    });

    test("the scan knows whether packages are installed", () => {
      for (const set of SETS) {
        for (const app of appNames) {
          const r = reports[set][app];
          const missing = r.skipped.filter((s) => s.kind === "package-not-installed");
          if (mode === "packages installed") {
            assert.equal(r.packages.installed, true, `${set}/${app}`);
            assert.deepEqual(missing, [], `${set}/${app} should resolve every import`);
          } else {
            assert.equal(r.packages.installed, false, `${set}/${app}`);
            assert.ok(missing.length > 0, `${set}/${app} should list the packages it could not read`);
          }
        }
      }
    });

    for (const leak of labels.leaks) {
      test(`leak ${leak.id}: ${leak.rule} ${leak.severity}/${leak.confidence} at ${at(leak.location)}`, () => {
        const findings = reports.leaky[leak.app].findings;
        const f = findings.find((x) => matchesLeak(x, leak));
        assert.ok(
          f,
          `no ${leak.rule} at ${leak.app}/${at(leak.location)} from ${leak.entry ? at(leak.entry) : "the browser"}. Found:\n` +
            findings.map((x) => `  ${x.rule} ${at(x.location)} <- ${x.entry ? at(x.entry) : "-"}`).join("\n"),
        );
        assert.equal(f.severity, leak.severity, "severity");
        assert.equal(f.confidence, leak.confidence, "confidence");
        if (leak.cap) assert.equal(f.cap && at(f.cap), at(leak.cap), "cap location");
        if (leak.limiter) assert.equal(f.limiter && at(f.limiter), at(leak.limiter), "limiter location");
        if (leak.proxy_guard) assert.equal(f.proxy_guard && at(f.proxy_guard), at(leak.proxy_guard), "proxy guard");
        if (leak.retry) assert.equal(f.retry, leak.retry, "retry kind");
        if (leak.calls) assert.deepEqual(f.calls.map(at).sort(), leak.calls.map(at).sort(), "calls in loop");
        if (leak.model) assert.equal(f.model?.id, leak.model.split(" ")[0], "model");
      });

      test(`leak ${leak.id}: fixed in the guarded twin at ${at(leak.guarded)}`, () => {
        const hit = reports.guarded[leak.app].findings.filter(
          (x) => x.rule === leak.rule && findingLines(x).has(at(leak.guarded)),
        );
        assert.deepEqual(hit, []);
      });
    }

    for (const app of appNames) {
      test(`leaky/${app}: every in-scope finding is a labelled leak`, () => {
        const extra = reports.leaky[app].findings
          .filter(inScope)
          .filter((f) => !labels.leaks.some((l) => l.app === app && matchesLeak(f, l)));
        assert.deepEqual(extra.map((f) => `${f.rule} ${at(f.location)} <- ${f.entry ? at(f.entry) : "-"}`), []);
      });

      test(`guarded/${app}: zero Critical or High findings, and no findings at all`, () => {
        const findings = reports.guarded[app].findings;
        assert.deepEqual(findings.filter((f) => f.severity === "Critical" || f.severity === "High"), []);
        assert.deepEqual(findings.map((f) => `${f.rule} ${f.severity} ${at(f.location)}`), []);
      });
    }

    for (const nf of labels.non_findings) {
      test(`non-finding ${nf.id}: no ${nf.rules.join("/")} at ${nf.set}/${nf.app}/${at(nf.location)}`, () => {
        const r = reports[nf.set][nf.app];
        // Not vacuous: the scanner must have seen the thing the label talks about.
        assert.ok(inventoryLines(r).has(at(nf.location)), `${at(nf.location)} is not in the scan inventory`);
        const hits = r.findings.filter((f) => nf.rules.includes(f.rule) && findingLines(f).has(at(nf.location)));
        assert.deepEqual(hits.map((f) => `${f.rule} ${at(f.location)} <- ${f.entry ? at(f.entry) : "-"}`), []);
      });
    }
  });
}
