# Accuracy

Summary of the two blind tests behind the figures in the README. The apps are open-source projects; their names, paths and labels are not published, and no issue was opened on them. Only counts are given here.

## Reading the figures

This part was moved here from the README; no figure in it changed.

Two blind tests, each on open-source Next.js apps the scanner had never seen.

- **Selection:** the apps were picked by a rule written down before the search (one GitHub search, taken in order, first apps that pass fixed rules), not by hand.
- **Labels first:** leaks were labelled from each app's code by a labelling agent before Bankrupt was first run on it.
- **Independent review:** every confirmed finding was checked one by one by an independent review, a fresh agent session; some verdicts were re-read in the main working session.
- **Shown apart:** the two tests are shown separately; they are not combined.

**The figures for this build are a re-run on the same apps, not a blind test.** Both tests were run again on 13 December 2026: the same apps at the same commits, the same procedure, and unchanged labels. The apps were blind when first tested, but not now: each shaped fixes made after its test, and the last fixes in this build were made to remove false findings that three of them showed. So the figures show what this build does on those apps. The original blind figures, from the build before 0.1.0, stand beside them, and the sections below also give the build before this last pass.

The first run's 31 and 15 are as published. The re-run uses a corrected scorer, which no longer lets one route's finding hide a second route's label on a shared handler. On the first run's reports it gives 34 and 16.

Read these plainly:

- **When Bankrupt confirms a leak, it is usually real. It finds a minority of the leaks there are.** In the larger test it reported 56 of 156 (36%).
- **This build's precision is measured on apps that shaped it.** On the same re-run, 0.1.0 as first shipped had 37 of 40 (93%) and 31 of 43 (72%) confirmed findings real. Its 15 false findings came from five causes, and the last pass before release fixed four of them in general, tested on invented code:
  - a usage quota checked inside a helper that runs the paid code (8 false findings in one app, now left for review);
  - an admin wrapper whose sign-in result the scanner could not read (now a review item);
  - a call in a method nothing calls (never confirmed now);
  - an output-cap finding on a model whose output is images (dropped).
  
  The fifth cause is not fixed: who pays when the user's own key is chosen in one branch of a provider switch, or passed in through a class constructor. 3 false findings in one app remain from it. A fourth false finding, on the admin-only route, is absent from this run only because the agent's review did not link that route this time. If it had, the scanner would still confirm a low-severity output-cap finding there, paid with the caller's own key. Only a new blind test can show how these fixes do on apps they were not made for.
- **What the fixes cost.** The quota check that guards the false findings also sits in front of 4 per-user-limit findings the independent review had judged real, so those are now left for review too: labelled leaks reported as confirmed in the release check fell from 23 to 19 of 32. In the larger test, 3 fewer labelled leaks were reported (59 to 56), all in one app: this time the agent left all 9 of its review items to the owner, the owner's answers were "skip", so its paid calls stayed unlinked and its verdict is INCOMPLETE (it was wrong before).
- **Recall and verdicts got better** from four changes made after the first runs. 0.1.0:
  - follows route handlers built by a factory;
  - reads the workspace packages an app imports;
  - checks for sign-in and limits itself on routes the agent's review names;
  - has a decision for routes only the operator can call.
- The release check is small, and most of its found leaks come from two apps; its 88% is not a general figure.
- The labels were written by labelling agents, with a sample of their claims re-checked against the source in the main working session. The method, the misses and the false alarms are summarised below. The apps are not named, and their per-app results are not published.

## Method, both tests

- **Selection.** One GitHub repository search (`topic:nextjs topic:ai`, TypeScript, 30 to 2,000 stars, pushed since 1 June 2026, not a fork, not archived), sorted by stars and walked in order. The first apps that passed five written rules were taken: not an app used during development; a licence file; a Next.js App Router app; a supported AI SDK listed and imported; at most 1,500 source files. The rules were written and committed before the search. No app was skipped for any other reason or swapped out after a scan.
- **Labels first.** One labelling agent per app, given only a written brief and the app's code, wrote every leak it found. The labels were committed before Bankrupt was run on that app. A sample of label claims was re-checked against the source in the main working session.
- **Run as a user would.** The skill was installed from GitHub with the real install command, `/bankrupt` was run in a new Claude Code session, and the owner's questions were answered "skip".
- **Independent review.** Every confirmed finding in a final report was checked one by one against the source by an independent review: an agent in a new session that saw only the finding's rule, file, line and route. Some of its verdicts were re-read in the main working session.
- **Nothing changed during a test.** Scanner, rules and skill were frozen from the first label to the last score.

## Final blind test, 12 December 2026

8 apps, 156 labelled leaks (BK001 9, BK002 115, BK003 5, BK005 27; no BK004 or BK009).

| What was measured | Result |
| --- | --- |
| Confirmed findings that are real leaks (independent review) | 20 of 21 (95%) |
| Labelled leaks reported, confirmed or left for review | 31 of 156 (20%) |
| Labelled leaks reported as confirmed | 15 of 156 (10%) |
| BK001 / BK002 / BK003 / BK005 reported | 2 of 9 / 9 of 115 / 0 of 5 / 20 of 27 |
| Needs-review findings that match a label | 18 of 31 |
| Agent review decisions that were wrong | 0 of 31 (23 left to the owner) |
| Final verdict right | 3 of 8 (3 incomplete, 2 wrong) |
| Same report on repeated runs | 8 of 8 apps |
| Crashes, internal errors | 0, 0 |
| Agent tokens added per run | 3,644 to 33,266 |
| Cost per app | $0.27 to $1.51 ($7.01 for all 8) |

**The false confirmed finding (1).** A per-user-limit finding on a route that refuses every caller without a server-side cron secret: there is no user to limit. Operator-only checks are now recognised (see the release check).

**Why leaks were missed (125).** Most because no entry point was linked to the paid call: a provider object chosen at run time, a service class behind an orchestrator, a job started by an event, or a route handler built by a factory call. One app's 29 per-user-limit labels rest on reading a limit that is off by default as absent; without them recall is 31 of 127 (24%).

## Release check, 13 December 2026

5 apps, 32 labelled leaks (BK001 4, BK002 13, BK003 1, BK005 14). Two apps had no labelled leak (their AI work runs in a separate backend); they test only for false alarms.

| What was measured | Result |
| --- | --- |
| Confirmed findings that are real leaks (independent review) | 23 of 26 (88%) |
| Labelled leaks reported, end to end | 19 of 32 (59%), 15 of them confirmed |
| Findings on a path linked by the agent's review | 14 of 14 real |
| Final verdict right | 4 of 5 (1 wrong) |
| Same report on repeated runs | 5 of 5 apps |
| Crashes, internal errors | 0, 0 |
| Agent tokens added per run | 3,574 to 32,046 |
| Cost per app | $0.27 to $1.42 |

This is a small check, and most of its found leaks come from one app. Its 59% is not a general figure.

**The false confirmed findings (3).** All three on one call that runs only when the user has connected their own provider account, so the user pays. Bankrupt reported it as the owner's cost.

**The wrong verdict (1).** An app whose paid calls all live in workspace packages outside the scan root read "NO CONFIRMED LEAKS in what was checked", and the report did not say those packages were unread. All 12 of its labelled leaks were missed.

**Other misses (1).** A per-user-limit label on a route with no sign-in, where the only limit is keyed by IP: the missing sign-in was reported, the limit was not reported separately.

## What changed in 0.1.0 after these tests

These changes were made after both tests, so the figures above stay as measured. Their effect on the same apps, which are no longer blind, is measured in the re-run below.

- **Unread local code is read or named.** Workspace packages and other local code the app imports are scanned when they can be resolved; anything still unread is named under "Not checked", and unread code that uses a paid SDK makes the scan INCOMPLETE. The app with the wrong verdict now reads HIGH RISK, with 9 of its 12 labelled leaks reported (8 confirmed, 1 for review, after the agent's review).
- **Who pays.** A call whose API key comes only from the request, with no fallback to the owner's key, is left out as the user's cost; a key read from a user's own record or settings becomes a review question. The 3 false findings above are not fixed: the user's key is chosen in one branch of a provider switch, which this rule does not follow.
- **Limiter keys.** A limit whose key the scanner cannot read is a review item, never a per-user guard, and an IP read from a header through a variable is now recognised as an IP key.

## Re-run on 0.1.0 as shipped, 13 December 2026

Both tests were run again with 0.1.0, every pre-release audit fix included. The re-run used the same 13 apps at the same commits, fresh clones, the same install and session steps, the same replies ("skip" to every owner question), and unchanged labels. The apps were blind when first tested; on the re-run they were not, because each had shaped changes made after its test. So these figures show what the shipped build does on those apps. They are not a new blind measurement.

Every confirmed finding not checked in the first runs (39) was checked the same way as before, by an independent review: an agent in a new session saw only the finding's rule, file, line and route. The other 44 keep their first verdicts. Old and new reports were counted with the same corrected scorer, so the first run's figures here are 34 and 16 where 31 and 15 were first published.

| What was measured | Final blind test: first run | Final blind test: 0.1.0 | Release check: first run | Release check: 0.1.0 |
| --- | --- | --- | --- | --- |
| Confirmed findings that are real leaks (independent review) | 20 of 21 (95%) | 37 of 40 (93%) | 23 of 26 (88%) | 31 of 43 (72%) |
| Labelled leaks reported, confirmed or left for review | 34 of 156 (22%) | 59 of 156 (38%) | 19 of 32 (59%) | 28 of 32 (88%) |
| Labelled leaks reported as confirmed | 16 of 156 (10%) | 27 of 156 (17%) | 15 of 32 (47%) | 23 of 32 (72%) |
| BK001 / BK002 / BK003 / BK005 reported | 2 / 12 / 0 / 20 | 6 / 29 / 0 / 24 | 4 / 4 / 0 / 11 | 4 / 9 / 1 / 14 |
| Final verdict right | 3 of 8 | 5 of 8 (2 incomplete, 1 wrong) | 4 of 5 | 5 of 5 |
| Same report on repeated runs | 8 of 8 | 8 of 8 | 5 of 5 | 5 of 5 |
| Owner questions | 20 | 15 | 2 | 5 |
| Agent tokens added per turn | 3,644 to 33,266 | 3,761 to 60,578 | 3,574 to 32,046 | 3,551 to 33,088 |
| Cost per app | $0.27 to $1.51 | $0.28 to $2.57 | $0.27 to $1.42 | $0.27 to $1.49 |

**What got worse, and why.**

- **Release check precision, 88% to 72%.** The 9 new false findings are all in the app whose code lives in workspace packages. The first run did not read those packages and found nothing there. 0.1.0 reads them, and 8 of its 17 confirmed findings are real.
  - 8 of the false ones are behind a per-team usage quota that the shared package checks before text and image generations. The scanner does not know that check, and nothing on its traced path looked like an unknown guard, so it confirmed them instead of asking.
  - 1 is a missing output cap on a model whose output is images.
- **Final blind test precision, 95% to 93%.** 3 new false findings:
  - 2 on an admin-only test route that is paid with the caller's own key. The agent's review rightly named that route as reaching the calls. On a route named by review, the scanner checks the function the route's wrapper is given, not the wrapper's own admin check. It also does not trace a key passed into a class constructor. That app now reads HIGH RISK on those two findings alone, which counts as a wrong verdict.
  - 1 in a method nothing calls, inside a class the review decided was reachable as a whole.
- **Tokens and cost.** Up on the four largest apps: most tokens added 60,578, most cost $2.57, $11.43 for all 8 against $7.01. The review now traces callers up to 4 steps and 10 files an item, to name the route that reaches a call, and more linked calls mean more to review.
- **Review items.** One app ends with 24 review items (10 in the first run), because once all its calls are linked, every route's own sign-in and budget helpers become items. It has 12 before the review.
- **The agent's copy of the report.** In 2 of the 22 reports shown, the agent did not copy the report word for word. One final message left out the five closing lines (assumptions, price date, "not a bill", "not a guarantee"); another changed one word in the list of calls looked for. In the first runs, all 15 matched. Neither changed a finding or a verdict.

**What got better.** Recall and verdicts, from four changes: route handlers built by a factory are followed; workspace packages an app imports are read; routes the review names are checked by the scanner itself; and routes only the operator can call have a decision of their own. The three wrong verdicts of the first runs are right now.

**Not re-measured:** whether each review decision was right by the answer keys (spot checks all agree), the causes of the misses, and Codex on these apps.

## This build: the final repair pass, 13 December 2026

The re-run above showed 15 false confirmed findings. The last pass before release fixed four of their causes in general, with tests on invented code, and changed no label:

1. **A check inside a helper that runs the paid code.** A helper handed the code that holds the paid call (`run({ execute: async () => paidCall })`) was never read, so a usage quota checked there was missed. Such a helper is now judged like a route wrapper, in the app and in workspace packages alike, and a check in it that refuses the request makes the finding needs-review.
2. **Route wrappers.** A wrapper whose sign-in result the scanner could not see tested gave neither a guard nor a review line. It is now a review line, on traced paths and on paths linked by review. Who pays follows a handler's parameters into the wrapper that calls it.
3. **Code nothing calls.** A paid call in a function or method that nothing in the scanned code uses is never confirmed, whatever a review decides about the class or file around it.
4. **Image output.** No output-cap finding on calls whose output is images.

The fifth cause is not fixed: a user's own key chosen in one branch of a provider switch, or passed in through a class constructor, is still counted as the owner's.

**Procedure.** The scanner was run on all 13 apps with this build and the decisions each app's re-run had written. The findings changed in 3 apps (two from the final blind test, one from the release check) and in no other. Those 3 were run end to end again, exactly as in the re-run: the skill installed from GitHub at this build, `/bankrupt` in a new headless Claude Code session, then "skip, to every question. Yes, write these decisions to .bankrupt.json and re-scan." where the agent asked owner questions, and the second sentence alone where it did not. The other 10 keep their re-run reports, whose findings this build reproduces. No confirmed finding in the 3 new final reports was new or changed (same rule, file, line and route as one checked before), so there was nothing new for the independent review to check; all of them had been judged real. One of them changed severity only (an output cap, High to Low, because no unlimited path to that call is confirmed now).

These apps were blind when first tested, and are not now. Three of them showed the false findings this pass fixed. The figures below are what this build does on them, not a blind measurement.

| What was measured | Final blind test: first run | Final blind test: 0.1.0 as first shipped | Final blind test: this build | Release check: first run | Release check: 0.1.0 as first shipped | Release check: this build |
| --- | --- | --- | --- | --- | --- | --- |
| Confirmed findings that are real leaks (independent review) | 20 of 21 (95%) | 37 of 40 (93%) | 37 of 37 (100%) | 23 of 26 (88%) | 31 of 43 (72%) | 27 of 30 (90%) |
| Labelled leaks reported, confirmed or left for review | 34 of 156 (22%) | 59 of 156 (38%) | 56 of 156 (36%) | 19 of 32 (59%) | 28 of 32 (88%) | 28 of 32 (88%) |
| Labelled leaks reported as confirmed | 16 of 156 (10%) | 27 of 156 (17%) | 26 of 156 (17%) | 15 of 32 (47%) | 23 of 32 (72%) | 19 of 32 (59%) |
| BK001 / BK002 / BK003 / BK005 reported | 2 / 12 / 0 / 20 | 6 / 29 / 0 / 24 | 6 / 26 / 0 / 24 | 4 / 4 / 0 / 11 | 4 / 9 / 1 / 14 | 4 / 9 / 1 / 14 |
| Final verdict right | 3 of 8 | 5 of 8 (2 incomplete, 1 wrong) | 5 of 8 (3 incomplete, none wrong) | 4 of 5 | 5 of 5 | 5 of 5 |
| Same report on repeated runs (apps run end to end) | 8 of 8 | 8 of 8 | 2 of 2 | 5 of 5 | 5 of 5 | 1 of 1 |
| Owner questions | 20 | 15 | 21 | 2 | 5 | 6 |
| Agent tokens added per turn | 3,644 to 33,266 | 3,761 to 60,578 | 3,761 to 60,578 | 3,574 to 32,046 | 3,551 to 33,088 | 3,551 to 33,088 |
| Cost per app | $0.27 to $1.51 ($7.01 for 8) | $0.28 to $2.57 ($11.43 for 8) | $0.28 to $2.57 ($11.90 for 8) | $0.27 to $1.42 | $0.27 to $1.49 ($3.56 for 5) | $0.27 to $1.49 ($3.69 for 5) |

The first-run recall figures here use the corrected scorer (34 and 16; 31 and 15 as first published).

**What changed, app by app (counts only).**

- **The app with the per-team quota (release check).** Its 8 quota-guarded findings, and 4 real per-user-limit findings behind the same check, are now left for review: one helper runs every generation after the quota check, so one review item stands for all of them. The image call has no output-cap finding. 4 confirmed findings remain, all real; the verdict is still HIGH RISK, and right. The agent asked the owner about the quota, and the answer was "skip".
- **The app with the admin-only route (final blind test).** In this run the agent left all 9 review items to the owner instead of naming that route, so its 4 paid calls stayed unlinked and the report is INCOMPLETE with no confirmed finding (it was a wrong HIGH RISK). With the earlier run's decisions, this build makes the route's missing-sign-in finding needs-review through the wrapper, but would still confirm a low-severity output-cap finding there that the caller's own key pays for (the unfixed fifth cause). It is absent here only because the route was not linked.
- **The app with the uncalled method (final blind test).** The method's call is no longer linked by the class-wide "reachable" decision; its output-cap finding is needs-review. The 7 confirmed findings are all real.

**What did not change.** The 3 false findings in the release check (the user's key chosen in one branch of a provider switch). The other 10 apps.

**Copy of the report.** All 6 reports shown in the 3 runs were copied word for word, ending with the new `End of report` line, and each was followed by the line saying the scanner's own output is the authority, with the command to print it.

**Not done:** a new blind test of this build; Codex on these apps; re-scoring each review decision against the answer keys.
