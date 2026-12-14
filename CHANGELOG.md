# Changelog

## 0.1.0

First public preview. A deterministic scanner, run as a Claude Code or Codex skill, that finds paid AI calls a user can trigger without sign-in, per-user limit, loop bound or output cap (BK001 to BK005, BK009), and prices the worst case from a dated price file.

Fixed before release, from the pre-release audit:

- Sign-in checks that let signed-out callers through are no longer counted: an exit taken when the user is signed in, a refusal the caller can skip with a value it sends, a check that only reads the session, a guard behind `&&` or after the paid call, `jwt.verify` with a callback, a helper that can return before its check.
- A rate limit keyed by a value the request supplies, alone or joined with the user id, is not per user.
- A cron-secret test that only checks the variable is set is not an operator-only check.
- Settings the request can override (`{ max_tokens: 200, ...body }`) and a `let` assigned again are not read as fixed.
- Review decisions apply to what they name: one call by `file:line`, reachability without the output cap, who pays on linked paths, two questions on one line.
- The rate-limited worst case prices the whole route; per-turn figures price one turn; output never exceeds the model's maximum.
- Nothing to scan, a broken `tsconfig.json`, an unreadable folder, a byte order mark, a flow-style pnpm workspace list and a `.bankrupt.json` that is not an object give a clear answer instead of a crash or a false "no leaks".
- The default report says what was not checked; it warns when the price file is over 90 days old.
- Key-shaped text in quoted code is redacted from every output.
- `--version`, real calendar dates for `--date`, a clear error for `--out`, and a Node.js version check.

Fixed before release, from the accuracy re-run on the shipped build (docs/accuracy.md):

- A check that stops the request inside a helper that is handed the code holding the paid call (`run({ execute: async () => ... })`) makes the finding needs-review, in the app and in workspace packages. Before, such a helper was never read, so a usage quota checked there was missed and the finding confirmed.
- A route wrapper whose sign-in or limit result the scanner cannot see tested is a review item; before, it was silently treated as no check. Who pays follows a handler's parameters into the wrapper that calls it.
- A paid call in a function or method nothing in the scanned code uses is never a confirmed finding, whatever a review decides about the code around it.
- No output-cap finding (BK005) on calls whose output is images.
- Every text report ends with `End of report: <n> lines above, checksum <x>.`, so a copy can be checked against the scanner's own output.
