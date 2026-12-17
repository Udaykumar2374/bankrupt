# Bankrupt

**Finds the user who could bankrupt your startup.**

Bankrupt finds the paid AI calls in your app that one user can trigger without limit (no sign-in, no per-user limit, a loop with no bound, retries with no maximum, no output cap, or a provider key in the browser) and prices the worst case from the providers' published prices. It runs as a skill in Claude Code or Codex: a deterministic scanner writes the report, and the agent only reviews what the scanner could not settle.

**When it confirms a leak, the leak is usually real.** Bankrupt was run end to end on 13 open-source apps, and every confirmed finding was checked one by one by an independent review: a fresh agent session that saw only the finding's rule, file, line and route. On this build, 37 of 37 confirmed findings were real leaks in the larger test and 27 of 30 in the smaller one. These apps were blind when first tested but are not now: some of them shaped the fixes in this build. When they were first tested blind, on an earlier build, the figures were 20 of 21 and 23 of 26 ([Accuracy](#accuracy)).

**It misses most leaks, so it is never a safety check.** In the larger test it reported 56 of the 156 leaks there were (36%). A clean report does not mean your app is safe.

![Bankrupt run in Claude Code on the corpus app quill: the report's summary box, then the same report as a web page](docs/demo.gif)

## Sample report

A real run on `corpus/leaky/quill`, a small Next.js app in this repository built with known leaks for testing (packages installed). The box at the top is the summary; `--explain` shows every figure's arithmetic, and `--html report.html` writes the same report as one web page:

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ BANKRUPTCY REPORT   quill   2026-12-13                                       │
├──────────────────────────────────────────────────────────────────────────────┤
│ Verdict: HIGH RISK                                                           │
│ 5 confirmed findings: 3 Critical, 2 High; none needs review.                 │
│                                                                              │
│ What one user could cost you, on the dearest route found (/api/chat):        │
│   Normal use  $1.05 a month (5 requests a day)                               │
│   Heavy use   $21.00 a month (100 requests a day)                            │
│   Worst case  no upper limit (about $25.20 an hour at 1 request a second)    │
│   Not priced: F3, because anyone who copies the key can use your account.    │
├──────────────────────────────────────────────────────────────────────────────┤
│ Fix first:                                                                   │
│   1. Your AI key is visible in the browser (BK009, F3)                       │
│   2. One user can use your AI as much as they like (BK002, F2)               │
│   3. Anyone can use your AI without signing in (BK001, F1)                   │
│   and 2 more below                                                           │
└──────────────────────────────────────────────────────────────────────────────┘

Scanned 15 files: 6 routes, 5 AI calls, 6 loops

CONFIRMED FINDINGS (5)
  F1  CRITICAL  Anyone can use your AI without signing in (BK001)
      app/actions/rewrite.ts:26  <- server function rewriteParagraph
      Cost: no upper limit (about $1.26 an hour at 1 request a second)
      Fix: Check the session inside the handler, before the paid call, and
           return 401 when there is none.
  F2  CRITICAL  One user can use your AI as much as they like (BK002)
      app/api/chat/route.ts:22  <- /api/chat
      Cost: no upper limit (about $25.20 an hour at 1 request a second)
      Fix: Add a rate limit or quota keyed by the signed-in user's id, checked
           before the paid call.
  F3  CRITICAL  Your AI key is visible in the browser (BK009)
      app/editor/autocomplete.tsx:8
      Cost: no upper limit, because anyone who copies the key can use your
            account
      Fix: Move the call to a route or server action that checks sign-in and
           limits each user; keep the key in a server-only variable (no
           NEXT_PUBLIC_ prefix) and rotate the exposed key.
  F4  HIGH  Your AI's answers have no length limit (BK005)
      app/api/chat/route.ts:22  <- /api/chat
      Cost: $0.007 a request, up to $1.28 for one request
      Fix: Set an output cap sized to what the feature needs, well below the
           model's maximum.
  F5  HIGH  A failed AI call is retried with no limit (BK004)
      lib/title.ts:8  <- /api/title
      Cost: $0.00012 a request
      Fix: Retry at most a few times (for example attempt < 3) with backoff,
           then give up and return an error.

Assumptions: 5 requests a day for a typical user, 100 for a heavy one; 1,000
             input and 500 output tokens a request (less where the code caps
             it); 1 request a second where nothing limits it.
  Prices from prices/2026-12.json (collected 2026-12-11), in effect on
    2026-12-13. These are assumptions, not measurements: change them in
    .bankrupt.json "usage".
All figures are estimates, not a bill. The scan is not a guarantee that the app
  is safe: it reports only what it can see in the code.
More: --explain shows the arithmetic, every assumption, the review details and
      what was skipped; --explain F1 shows one finding; --json has everything;
      --html <file> writes this report as a web page.
End of report: 61 lines above, checksum aa8f7e0e.
```

## Install

Version 0.1.1, an early preview.

```
npx skills add Udaykumar2374/bankrupt
```

Then run `/bankrupt` in your agent, from the project root. The agent runs the scanner with `node`, so Node.js 20 or later must be on your PATH; an older Node gets a message saying so.

- The scanner, its rules, the price file and the TypeScript compiler it parses with are bundled in the skill folder. Nothing else is installed, nothing is downloaded at run time, and Bankrupt sends nothing anywhere.
- The `skills` installer is a third-party tool. It needs Node.js 22.20 or later, and it collects anonymous usage data unless you set `DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1` ([its README](https://github.com/vercel-labs/skills#telemetry)).
- **Without the installer:** copy the `skills/bankrupt` folder of this repository into your project as `.claude/skills/bankrupt` (Claude Code) or `.agents/skills/bankrupt` (Codex). That is all the installer does.
- **The scanner's own output is the authority.** The agent copies the report into its reply, and a model can drop a line or change a word while copying. To print the report exactly as the scanner wrote it, run `node .claude/skills/bankrupt/scripts/bankrupt.mjs .` in the project folder (`.agents/skills/...` for Codex). Every report ends with `End of report: <n> lines above, checksum <x>.`: if the agent's copy has a different count or no such line, trust the scanner's output.
- **Without an agent:** run the scanner directly: `node skills/bankrupt/scripts/bankrupt.mjs <project dir>` from a clone of this repository. `--explain F3` shows one finding's arithmetic and path, `--json` prints everything, `--html report.html` also writes the report as one web page (it loads nothing from the network), `--version` prints the version. It exits 0 when it prints a report, whatever the verdict, and 2 when it cannot run (a wrong option, a folder that does not exist, a file it cannot write).

## How a run works

1. **The scanner reads the code.** It is deterministic and uses no LLM. It parses the project with the TypeScript compiler, finds every call to a paid AI service, every entry point a user can reach (Next.js routes and server functions, Express routes), and the sign-in checks, rate limits, loop bounds and output caps on the way from one to the other. Workspace packages the app imports are read too.
2. **It prices each finding** from the provider's published price, the model named in the code, and stated usage assumptions you can change.
3. **It sorts findings into two tiers.** *Confirmed*: traced end to end with nothing on the path that could be a guard it does not know. *Needs review*: something on the path might be a guard (a helper that throws "Not authorized", a limiter whose key it cannot read, an API key that may be the user's own). These are grouped into review items, one per root cause.
4. **The agent reviews only those items.** It reads only the lines each item lists and decides: guard or not a guard, reachable or not, user's key or yours. Anything it cannot settle from those lines becomes a plain yes/no question to you.
5. **With your approval** it writes the decisions to `.bankrupt.json` and re-runs the scanner. The second report is the final one. The agent never adds, removes or re-rates a finding itself.

| Leak | What it means |
| --- | --- |
| BK001 | A paid call reachable without sign-in |
| BK002 | No per-user rate limit or quota on a paid path |
| BK003 | A paid call inside a loop with no upper bound |
| BK004 | Retries with no maximum |
| BK005 | No real cap on output length |
| BK009 | A provider key exposed to the browser |

These are forms of what OWASP calls Unbounded Consumption, ranked sixth in its 2026 Top 10 for LLM Applications ([LLM06:2026](https://genai.owasp.org/top-10-for-llm-applications-2026/)), up from tenth in 2025 ([LLM10:2025](https://genai.owasp.org/llmrisk/llm102025-unbounded-consumption/)).

The verdict is HIGH RISK (a serious leak confirmed), INCOMPLETE (too much could not be checked to say anything, and the report says what), or NO CONFIRMED LEAKS *in what was checked*, never "safe".

## Settings: `.bankrupt.json`

None are needed. The file sits in the project root; the agent writes your review decisions to it, with your approval, and you can add the rest by hand. `--explain` lists any entry the scanner could not use.

### Compare a user's cost with what they pay

Add your plans, priced in US dollars a month:

```json
{
  "plans": [
    { "name": "Free", "price": 0 },
    { "name": "Pro", "price": 20 }
  ]
}
```

The report then compares each plan with the cost of one user. From a real run on `corpus/leaky/quill`, the sample app above:

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ BANKRUPTCY REPORT   quill   2026-12-13                                       │
├──────────────────────────────────────────────────────────────────────────────┤
│ Verdict: HIGH RISK                                                           │
│ 5 confirmed findings: 3 Critical, 2 High; none needs review.                 │
│                                                                              │
│ What one user could cost you, on the dearest route found (/api/chat):        │
│   Normal use  $1.05 a month (5 requests a day)                               │
│   Heavy use   $21.00 a month (100 requests a day)                            │
│   Worst case  no upper limit (about $25.20 an hour at 1 request a second)    │
│   Not priced: F3, because anyone who copies the key can use your account.    │
├──────────────────────────────────────────────────────────────────────────────┤
│ Fix first:                                                                   │
│   1. Your AI key is visible in the browser (BK009, F3)                       │
│   2. One user can use your AI as much as they like (BK002, F2)               │
│   3. Anyone can use your AI without signing in (BK001, F1)                   │
│   and 2 more below                                                           │
└──────────────────────────────────────────────────────────────────────────────┘

Scanned 15 files: 6 routes, 5 AI calls, 6 loops

PLANS (from .bankrupt.json)
  Free, $0 a month: normal use exceeds the price; heavy use exceeds the price;
    worst case no upper limit
  Pro, $20 a month: normal use within the price; heavy use exceeds the price;
    worst case no upper limit
...
```

With one plan, the box names it: `What one user on your Pro plan ($20 a month) could cost you, on the dearest route found (/api/chat):`.

### Other settings

| Key | What it sets | Example |
| --- | --- | --- |
| `usage` | The usage assumptions behind every figure. Defaults: 5 and 100 requests a day, 1,000 input and 500 output tokens a request, 1 request a second. | `{ "typical_per_day": 20, "heavy_per_day": 300, "input_tokens": 2000, "typical_output_tokens": 800, "calls_per_second": 2 }` |
| `model` | The model to price a call at when the code does not name it. Without it, such a call is priced as a range over the models found, and the report says so. | `"claude-sonnet-5-5"` |
| `guards` | A sign-in check or limit the scanner does not know. `type`: `auth`, `rate` (per user), `ip-rate` (per IP address only) or `operator` (refuses everyone without your cron or webhook secret). | `[{ "function": "lib/auth.ts#requireUser", "type": "auth" }]` |
| `entries` | An entry point the scanner does not find, as file and export. | `[{ "file": "lib/jobs.ts", "export": "runDigest" }]` |
| `endpoints` | Whether a client whose base URL is set at run time is billed or a model server on your own machine, by environment variable or the client's file. | `{ "LLM_BASE_URL": "local" }` |
| `accepted` | A finding you accept, with the reason. It leaves the findings and the figures and is listed apart. `route` is optional. | `[{ "rule": "BK002", "at": "app/api/chat/route.ts:22", "reason": "internal tool, 5 users" }]` |
| `not_guards` | A review item decided not to be a guard: its findings stand. | `[{ "ref": "lib/session.ts#check", "reason": "reads only a header the caller sends" }]` |
| `user_pays` | A "who pays" review item whose API key is each user's own: its findings are listed apart. | `[{ "ref": "lib/ai.ts#clientFor", "reason": "key from the user's settings only" }]` |
| `reachable`, `unreachable` | Whether users can trigger the paid calls of a review item that no entry point reaches. `reachable` takes the `route` that reaches them, which the scanner then checks itself. | `[{ "ref": "lib/summary.ts#summarize", "route": "app/api/notes/route.ts#POST", "reason": "called on save" }]` |

Review decisions (`guards`, `endpoints`, `not_guards`, `user_pays`, `reachable`, `unreachable`, `accepted`) may carry `"decided_by": "user"` or `"agent"`. Every field is described in the comments of `readConfig` in [scanner/src/project.mjs](scanner/src/project.mjs).

## Accuracy

Two tests on open-source Next.js apps, picked by a rule written before the search, with leaks labelled from each app's code by a labelling agent before the first scan and every confirmed finding checked one by one by an independent review (a fresh agent session). The method, the full figures and what changed between builds are in [docs/accuracy.md](docs/accuracy.md).

**Final blind test: 8 apps, 156 labelled leaks.**

| What was measured | This build, re-run on the same apps (not blind) | First blind run, 12 December 2026 |
| --- | --- | --- |
| Confirmed findings that are real leaks (independent review) | 37 of 37 (100%) | 20 of 21 (95%) |
| Labelled leaks reported, confirmed or left for review | 56 of 156 (36%) | 31 of 156 (20%) |
| Labelled leaks reported as confirmed | 26 of 156 (17%) | 15 of 156 (10%) |
| Final verdict right | 5 of 8 (3 incomplete, none wrong) | 3 of 8 (3 incomplete, 2 wrong) |
| Same report on repeated runs | 8 of 8 apps | 8 of 8 apps |

**Release check: 5 apps (2 had no labelled leak), 32 labelled leaks.**

| What was measured | This build, re-run on the same apps (not blind) | First blind run, 13 December 2026 |
| --- | --- | --- |
| Confirmed findings that are real leaks (independent review) | 27 of 30 (90%) | 23 of 26 (88%) |
| Labelled leaks reported, end to end | 28 of 32 (88%) | 19 of 32 (59%) |
| Final verdict right | 5 of 5 | 4 of 5 (1 wrong) |
| Same report on repeated runs | 5 of 5 apps | 5 of 5 apps |

- **This build's figures are a re-run on the same apps, not a blind test.** The apps were blind when first tested, but some of them shaped the fixes in this build. The first blind runs, on the build before 0.1.0, stand beside them.
- **When Bankrupt confirms a leak, it is usually real. It finds a minority of the leaks there are.** In the larger test it reported 56 of 156 (36%).
- **The release check is small.** Most of its found leaks come from two apps; its 88% is not a general figure.
- **The first run's 31 and 15 are as published.** The re-run's corrected scorer gives 34 and 16 on the same reports.

## Tokens and cost

The scanner itself uses no tokens. The agent's review does, because it reads code. Measured per app, as tokens added to the agent's context over a session with no skill, and as the dollar cost of the whole run:

| Test (Claude Code) | Tokens added per run, this build (re-run) | Cost per app, this build (re-run) | First blind run: tokens, cost |
| --- | --- | --- | --- |
| Final blind test, 8 apps | 3,761 to 60,578 | $0.28 to $2.57 | 3,644 to 33,266; $0.27 to $1.51 |
| Release check, 5 apps | 3,551 to 33,088 | $0.27 to $1.49 | 3,574 to 32,046; $0.27 to $1.42 |

An app with no review items costs one short turn. The cost grows with the number of review items. In 0.1.0 the review also traces callers (at most 4 steps and 10 files an item) to name the route that reaches a call, which costs more on large apps.

## Known limits

- **It misses most leaks.** The main cause: the scanner cannot link a paid call to an entry point when the path runs through a provider object chosen at run time, a service class behind an orchestrator, a job started by an event, or a handler built by a factory. It then says so, and the verdict is INCOMPLETE.
- **Paid calls outside the rules are invisible:** `fetch` to an OpenAI-compatible gateway at a configured URL; video, speech, image and captioning APIs other than those listed below; calls inside third-party packages.
- **Next.js App Router and Express only**, and Express support is experimental. JavaScript and TypeScript only.
- **A check it does not know can be missed, and the finding behind it confirmed.** The scanner treats as a possible guard any check on the path that refuses the request, in the route, in a route wrapper, or in a helper that runs the paid code. A check outside those places, or one whose refusal names neither sign-in nor a limit, can still be missed. Declare such a check in `.bankrupt.json` "guards". In the re-run of 0.1.0 as first shipped, 9 of 83 confirmed findings were false for this reason; this build leaves those 9 for review.
- **Who pays.** A key that comes only from the request is the user's, and such calls are left out. A key read from a user's settings becomes a question. A call whose branch depends on the provider (your key for one provider, the user's for another), or whose key is passed in through a class constructor, is still counted as yours.
- **Review often ends in questions to you.** The agent reads only the lines an item lists, which seldom settle a run-time setting.
- **Scan time** reaches about a minute on apps with 1,200 files or more.
- **BK004 and BK009** have not been measured on real apps: no blind-test app had one.
- **Tested agents: Claude Code and Codex.** Other agents that read the Agent Skills format should work but are untested.
- **Dollar figures are estimates** under stated assumptions, never a bill.

## Not in this version

Planned at the start and not shipped: leak types BK006 to BK008 and BK010 to BK012 (input-size caps among them); retries with no backoff (BK004 finds only retries with no maximum); email, SMS, media and storage services; Python; `/bankrupt fix`, `/bankrupt prove` and a CI command; Express middleware followed as a guard; webhooks and background jobs as entry points of their own (declare them in `.bankrupt.json` "entries"); an "ignored paths" setting; a scheduled check of the price file's age (the report warns when its prices are over 90 days old).

## Roadmap

- **Next:** a CI mode, which runs the scanner on a pull request and fails it on a new confirmed leak; and a fix mode, `/bankrupt fix`, which proposes the missing guard for a confirmed finding as a change you review.
- **Open to contributors:** service rules, prices and guard patterns. Each is a data file, not code; [CONTRIBUTING.md](CONTRIBUTING.md) has a worked example of each.
- **Later:** Python, and a prove mode, `/bankrupt prove`, which shows that a finding is real without calling a paid service.

## Supported

| | |
| --- | --- |
| Frameworks | Next.js App Router (routes, server functions, `proxy.ts`/middleware), Express (experimental) |
| SDKs | `openai`, `@anthropic-ai/sdk`, `@google/genai`, `@google/generative-ai`, the AI SDK (`ai` with `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, and the AI Gateway) |
| Sign-in | Better Auth, Clerk, Supabase, Auth.js (next-auth), Passport, Firebase Admin, `jose`, `jsonwebtoken`; any other check can be declared in `.bankrupt.json` |
| Rate limits | `@upstash/ratelimit`, `rate-limiter-flexible`, `express-rate-limit`, Arcjet; others can be declared |
| Prices | OpenAI, Anthropic, Google Gemini, Vercel AI Gateway, in `prices/2026-12.json`, each with its source page and date |
| Agents | Claude Code and Codex (tested) |

## Adding a service or a price

Services, guards and prices are data files, not code. See [CONTRIBUTING.md](CONTRIBUTING.md) for a worked example of each, and [rules/README.md](rules/README.md) for every field.

## Licence

MIT. See [LICENSE](LICENSE). The skill bundles the TypeScript compiler 6.0.3, which is Apache-2.0: its licence and third-party notices are in `skills/bankrupt/scripts/vendor/typescript/`.
