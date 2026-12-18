# Changelog

## Unreleased

- Docs: README, `docs/accuracy.md` and `ACCEPTANCE.md` said confirmed findings were "checked by hand". They were checked one by one by an independent review, a fresh agent session that saw only each finding's rule, file, line and route, and the labels were written by labelling agents. The wording now says so. No figure changed.

## 0.1.1

A new report layout. Findings and figures are unchanged: the same findings, tiers, severities and costs, and the `--json` output on every corpus app is byte-identical to 0.1.0's apart from the version number.

- New report layout: a summary box at the top, short findings, and the whole report within 80 columns.
- Plain-English titles for every leak type, with the code after them.
- "Fix first": the three most urgent findings, in the summary box.
- `--html <file>`: the report as one self-contained web page.

In detail:

- A summary box at the top of the text report, at most 80 columns wide: the verdict with its counts, what one user could cost (normal use, heavy use, worst case), why any confirmed finding is not priced, and "Fix first", the three most urgent findings. A provider key in the browser comes first, then severity, then the cost an hour. With no confirmed leak, or an INCOMPLETE verdict, the box says that this does not mean the app is safe.
- Every leak type has a plain-English title for people who do not write code, with its code after it: "Your AI key is visible in the browser (BK009)".
- Each finding shows one short cost line, with dollars rounded (to the cent from $0.01, else two significant figures with no trailing zeros, as in $0.007). The model, the figure per 1,000 requests and the ceiling of one request moved to `--explain`, which is unchanged.
- The whole default report wraps at 80 columns, counting wide characters (CJK, emoji) as two; a wrapped line goes on under the text after its label.
- The first line of the summary reads "Scanned N files: N routes, N AI calls, N loops".
- `--html <file>` also writes the report as one self-contained web page, in light and dark mode, with no network requests. It writes out what the text leaves to `--explain`, and ends with the text report's own last line, count and checksum.
- The skill shows each report in a fenced code block, word for word, recognises a report by its new first lines, and offers the web page at the end of a run.
- `corpus/verdicts/`: two small apps whose confirmed findings give MEDIUM RISK and LOW RISK.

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
