# Phase 0 findings: verify and decide

Collected 2026-12-11. Every fact below was read on that date from the source linked next to it. Prices were copied from the providers' own pages, not from memory. Where something could not be checked, it says so.

Method, in brief: competitor repositories were cloned or read through the GitHub API and their READMEs and source were read (no competitor code was run). Package facts come from the npm and PyPI registries. Docs and pricing pages were fetched as Markdown where the site offers it, otherwise as HTML.

---

## 1. Competitors, re-checked

### 1.1 valta-leak (closest competitor)

- **Repo:** [Valta-hq/valta-leak](https://github.com/Valta-hq/valta-leak). The `Billionaire664/valta-leak` link quoted elsewhere redirects here; the npm package still points at the old name. MIT, TypeScript, 0 stars. Created 2026-07-13, last push 2026-11-10 (read at commit `40d984a`).
- **npm:** `valta-leak@0.1.0`, published 2026-07-13. **The npm release is older than the repo:** the config file, the quadratic history estimate and the dynamic-model fallback (merged in November) are not published.
- **How it works:** ts-morph (TypeScript compiler API) over `**/*.{ts,tsx,js,jsx}`, one file at a time. It does no cross-file tracing. JS/TS only. It recognises only three call shapes: `.messages.create`, `.chat.completions.create`, `.completions.create`. Its README says the Vercel AI SDK, LangChain `.invoke`, Gemini `.generateContent` and raw `fetch` are not detected.

**What it detects**

| Check | Detail |
| --- | --- |
| Unbounded agent loop | `while (true)` / `for (;;)` containing an LLM call with no step limit, timeout or `AbortController` visible in the loop body (decided by text heuristics on names such as `maxSteps`). |
| Growing message history | In an unbounded loop, `history.push(...)` re-sent as `messages`. Priced as a quadratic series, capped at the context window. |
| Retry with no backoff | `catch` / `.catch()` that calls the LLM again with no `setTimeout`/`sleep`/`delay`/backoff. FAIL if recursive, WARN if inline. |
| Large system prompt in a loop | Static system prompt of 300+ tokens declared inside a loop (counted with `gpt-tokenizer`). |
| Hardcoded API key | Regex `sk-…`, `sk-ant-…`, `sk-proj-…` in source. |

**Output:** a text report (or `--json`) with `[FAIL]`/`[WARN]`, file:line, a risk sentence and **"Maximum Exposure: ~$X / hour"**, the assumptions (about 500 input / 150 output tokens, an assumed latency per model, a default 2x SDK-retry multiplier) and the pricing snapshot date (`2026-07-12`, five months stale). Exit code 1 on any FAIL. An unknown or dynamic model falls back to the most expensive listed price with a full context window. Optional `valta.config.json` (`sdk_default_retries`, `custom_endpoint_costs`, `average_message_tokens`).

**What it does not do**

- No entry points. It does not know whether a route, server action or job can reach the loop, or whether the caller is signed in or rate limited.
- No per-user or per-plan view: no monthly cost, no comparison with what a user pays.
- No `while (!done)` / negated-flag loops or `do…while` (listed as roadmap). **The sample report in PLAN.md (BK003, `while (!done)`) is exactly the case valta-leak misses.**
- No output-cap or input-size checks, no model-choice check, no fan-out, no non-AI services.
- No Python. No skill or agent integration.

### 1.2 ai-pr-cost-guard

- **PyPI:** `ai-pr-cost-guard@0.3.1` (first release 2026-11-21, last 2026-11-29; 3 releases). Part of the "MCP Shieldwall" suite.
- **Repo:** the README's GitHub Action and pre-commit links (`andrejpimenov122-lab444/ai-pr-cost-guard`) **do not resolve**. The live repo is [andrejpimenov122-lab/ai-pr-cost-guard](https://github.com/andrejpimenov122-lab/ai-pr-cost-guard) (last push 2026-12-08). Source: [PyPI page](https://pypi.org/project/ai-pr-cost-guard/).
- **Detects:** `COST-001` exposed OpenAI/Anthropic/Gemini keys (including `.env` and `.ipynb` outputs); `COST-002` LLM SDK calls inside unbounded `while`/`for` loops or unbounded retry decorators; `COST-003` missing, invalid or over-policy `max_tokens` / `max_output_tokens`; `COST-004` missing finite timeout on the client or request.
- **Output:** text, Markdown summary or SARIF; runs as a CLI on a directory **or** on staged changes (`--git-diff`), as a GitHub Action or as a pre-commit hook. It also has an "MCP server" and a pricing calculator.
- **Does not do:** entry points, auth or rate-limit checks, per-user or per-plan cost, non-AI services. PLAN.md's "pattern checks on a diff" is half right: it also scans whole directories.

### 1.3 Decepticon `unbounded-consumption` skill

- **Repo moved:** `PurpleAILAB/Decepticon` now resolves to [BitterSecurity/Decepticon](https://github.com/BitterSecurity/Decepticon) (about 11,000 stars, Apache-2.0, active 2026-12-09). Skill path: `packages/decepticon/decepticon/skills/standard/analyst/unbounded-consumption/SKILL.md`.
- **What it is:** red-team instructions for OWASP LLM10 (written as "LLM10:2025" in the skill). It covers recognition signals, attack vectors (prompt expansion, model-tier escalation, runaway agent loops, fan-out, free-tier wallet drain), PoC `curl` payloads and CVSS scores. It **also** includes a short source-audit step, but that step is `grep -rE` for routes, `max_tokens`, `rate_limit` and model-from-request.
- **Output:** an engagement finding for a pentest report. No dollar figures from code, no file:line tracing.
- **Does not do:** deterministic scanning, pricing, plan economics or fixes. It is written for attackers testing live systems, as PLAN.md says.

### 1.4 Runtime guards: llm-spendguard and llm-leash

- [llm-spendguard](https://pypi.org/project/llm-spendguard/) `0.16.60` (109 releases, latest 2026-12-10). A pre-spend gate: caps per call, refuses unknown models, reconciles against the invoice, and plans job routing. Its `spendguard scan` reads **coding-agent transcripts** to show what agent work costs at API rates. It does not read app code for leaks.
- [llm-leash](https://pypi.org/project/llm-leash/) `2.30.0` (latest 2026-05-21). Runtime firewall for agents: per-session USD cap, mid-stream cancel, audit log, kill switch.
- **Does not do:** either find leaks in source. PLAN.md's description ("a fix, not a finder") holds.

### 1.5 TokenLeak

- [Ruthwik-Data/tokenleak](https://github.com/Ruthwik-Data/tokenleak) (MIT, Python, 0 stars, last push 2026-09-03). It reads usage-log CSVs (OpenAI export or generic app logs) and reports top models, costly endpoints, runaway sessions, long prompts and spikes against a dated `pricing.json`.
- **Does not do:** read code. It works only after the fact, as PLAN.md says.

### 1.6 Tools PLAN.md does not list

| Tool | What it detects | Output | What it does not do |
| --- | --- | --- | --- |
| [llm-authz-audit](https://pypi.org/project/llm-authz-audit/) (repo now [getagentidentity/llm-authz-audit](https://github.com/getagentidentity/llm-authz-audit); v0.1.4, Feb 2026, dormant, 8 stars) | **Unauthenticated LLM endpoints** (FastAPI/Flask via Python AST; Express by regex on `app/router.get/post("…")`) and **LLM endpoints without rate limiting** (Python only: slowapi, fastapi-limiter, flask-limiter, same file). Also secrets, prompt injection, RAG ACLs, MCP permissions and 9 other analyzers. | Console, JSON, SARIF; `npx llm-authz-audit scan .` (npm wrapper around Python). | No cost or dollars. No Next.js route handlers or server actions. No cross-file path to the paid call. Rate-limit check is Python-only. **It is the only tool found that links an entry point to auth and rate-limit checks, which overlaps BK001/BK002.** |
| [tokentoll](https://github.com/Jwrede/tokentoll) (PyPI 0.8.3, active 2026-12-08) | Static scan of Python/JS/TS LLM call sites (OpenAI, Anthropic, Vercel AI SDK, Google GenAI), with constant propagation to resolve model names. | PR comment: per-call-site cost **delta** and monthly delta against a budget policy (PASS/WARN/FAIL). | Assumes a flat `calls_per_month` per call site. No entry points, auth, rate limits, loops or per-user view. Its README lists route-aware frequency and cross-file JS/TS resolution as "Future". |
| [cost-police skill](https://github.com/varuntej07/tej-stack/tree/main/plugins/tej-stack/skills/cost-police) (tej-stack, created Aug 2026, 1 star) | An agent skill covering token waste, "runaway risk" (loops, abusers) and infrastructure cost. A stdlib-Python **regex** inventory script (`scan_costs.py`) lists candidates; the **agent** reads code and **fetches live prices** to do the arithmetic. | Agent-written report with arithmetic and a refute check per finding. | Not deterministic (the agent decides findings), needs network for prices, no call graph, no plan-revenue comparison. **Closest thing to Bankrupt as a skill**, but the agent does the detection. |
| [sast-llmdos skill](https://github.com/mstfknn/sast-skills) (15 stars, active) | Agent-run SAST for missing token caps and iteration limits on user-reachable paths (Python, Vercel AI SDK). | Agent-written findings. | The LLM does the detection; no pricing. |
| [ai-llm-dos skill](https://github.com/noorqureshi/security-skills) | Bug-bounty technique notes for denial-of-wallet. | Prose. | No scanning. |

### 1.7 Are the four gaps in Part B1 still open?

| PLAN.md gap | Status on 2026-12-11 |
| --- | --- |
| 1. Door-to-cost tracing | **Partly taken.** llm-authz-audit links Express/FastAPI/Flask routes to auth and rate-limit checks, but without cost, without Next.js and without cross-file paths. sast-llmdos does it with an LLM. No tool does it **deterministically, across files, with a price**. |
| 2. Unit economics (cost per user against plan price) | **Open.** No tool found compares per-user cost with plan revenue. |
| 3. Beyond AI calls | **Partly taken** by cost-police (agent-driven) and valta-leak's `custom_endpoint_costs` (manual). No deterministic rule set for email/SMS/media/storage. |
| 4. Full loop inside the coding agent | **Partly taken** by cost-police (report, then fixes on request). No find, fix, re-scan and prove loop with a deterministic scanner. |

**Conclusion:** the combination is still unclaimed: a deterministic scanner, entry point to paid call across files, priced per user and set against plan revenue. No scope cut is needed. Positioning should lead with determinism, door-to-cost tracing and unit economics, because "loop + dollar figure" is already done by valta-leak.

---

## 2. Answers to the Part B8 open questions

### Q1. Parser: which gives reliable JS/TS call graphs with the fewest dependencies?

**Recommendation: the TypeScript 6 compiler API, pinned to `typescript@6.0.3`, used directly, without ts-morph.**

The key fact: **`typescript@latest` is now 7.0.2**, the Go-native compiler shipped as per-platform binaries. The [TypeScript 7.0 announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/) says 7.0 ships **without a programmatic API**. A new, different API is planned for 7.1, which is still in beta (`7.1.0-beta`, 2026-10-20). Tools that need the compiler API stay on 6.0; Microsoft publishes `@typescript/typescript6` for running both side by side.

| Option | Version / deps (npm, 2026-12-11) | Cross-file symbols and types | Fit |
| --- | --- | --- | --- |
| **`typescript@6.0.3`** | 0 dependencies; pure JS; `lib/typescript.js` is 9.1 MB; Node ≥14.17 | Yes: `Program` + `TypeChecker` resolve imports, re-exports, path aliases, and calls on aliased clients | **Chosen.** One file, same on every OS (P4), bundles into the skill. |
| ts-morph 28.0.0 | 2 deps + `@ts-morph/common`, which bundles TypeScript **6.0.2** plus 3 deps | Same (wraps TS 6) | Friendlier API, but more dependencies and still TS 6 underneath. Used by valta-leak. |
| oxc-parser 0.162.0 | 1 dep + 19 native binaries per platform; Node ≥20.19 | Parse only; you build resolution yourself | Fast, but native binaries make a portable skill bundle hard and give no type information. |
| `@babel/parser` 8.1.7 | 1 dep; Node ≥22.18 | Parse only | No resolution. |
| web-tree-sitter 0.27.2 | 0 deps (WASM) | Parse only | The best route later for **Python (S2)**, through a WASM grammar, with no native build. |

Plan for the TS 7 move: keep parser access behind one module, and revisit when the 7.1 API is stable.

### Q2. Which two or three web frameworks cover most AI apps?

**Recommendation: Next.js App Router (16.x) first, Express (5.x) second. Hono third, later.**

Evidence (GitHub code search, file counts, 2026-12-11; approximate):

| Query | Files |
| --- | --- |
| `from 'ai'` in `route.ts` (Next.js route handlers) | 18,688 |
| `@anthropic-ai/sdk` in `route.ts` | 15,328 |
| `from 'openai'` in `route.ts` | 13,328 |
| `from 'openai'` + `from 'express'` | 11,712 |
| `from 'openai'` + `"use server"` (Next.js server functions) | 1,556 |
| `from 'openai'` + `from 'hono'` | 401 |
| `from 'openai'` + `from 'fastify'` | 364 |

npm downloads, last month: express 913M, hono 499M, next 400M, fastify 104M. Hono's high count does not match its low share of AI-app code above, which suggests most of its downloads are transitive. I did not verify that cause.

Entry points Bankrupt must treat as doors, from the current Next.js docs:

- `app/**/route.(ts|js)` exporting `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/… ([route.js](https://nextjs.org/docs/app/api-reference/file-conventions/route)).
- **Every Server Function** (`"use server"`), because the [Next.js docs](https://nextjs.org/docs/app/getting-started/mutating-data) say they "are reachable via direct POST requests, not just through your application's UI. Always verify authentication and authorization inside every Server Function."
- **`middleware` is renamed to `proxy`** (`proxy.ts`). The old name is deprecated ([proxy.js](https://nextjs.org/docs/app/api-reference/file-conventions/proxy)). Auth done only in Proxy is an **optimistic check**, per the [authentication guide](https://nextjs.org/docs/app/guides/authentication). Bankrupt should treat proxy-only auth as lower confidence than a check inside the handler.
- Express: `app|router.METHOD(path, ...middlewares, handler)` and `app.use(middleware)`.

Webhooks and scheduled jobs (S6) are not framework-specific in either. In Next.js they are route handlers too; Vercel cron hits a route path. Phase 2 should treat them as route handlers named in config.

### Q3. Which AI providers and SDKs must be in the first rule set?

npm downloads, last month: `@anthropic-ai/sdk` 329M, `openai` 274M, `ai` (Vercel AI SDK) 205M, `@google/genai` 152M, `@aws-sdk/client-bedrock-runtime` 110M, `@ai-sdk/openai` 109M, `@ai-sdk/anthropic` 104M, `@ai-sdk/google` 62M, `@langchain/core` 38M, `@mistralai/mistralai` 29M, `@openrouter/ai-sdk-provider` 22M. PyPI: openai 408M, anthropic 220M, google-genai 172M, langchain 163M, litellm 119M.

**First rule set (v1.0, JS/TS):**

| SDK (current version) | Paid calls to mark | Cap parameter | Facts from the official docs/README |
| --- | --- | --- | --- |
| `openai` 7.73.0 | `responses.create`, `chat.completions.create`, `embeddings.create`, image generation | `max_output_tokens` (Responses) / `max_completion_tokens`, `max_tokens` (Chat) | Retries **2 times by default** with exponential backoff; default timeout **10 minutes** ([README](https://www.npmjs.com/package/openai)). |
| `@anthropic-ai/sdk` 1.20.0 | `messages.create`, `messages.stream` | `max_tokens` | `max_tokens` is a **required** parameter ([Messages API](https://platform.claude.com/docs/en/api/messages/create)). |
| `ai` 7.1.4 (+ `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`) | `generateText`, `streamText`, `generateObject`, `streamObject`, `embed`, `embedMany`, `ToolLoopAgent`, `WorkflowAgent` | `maxOutputTokens`; loops: `stopWhen` | `maxRetries` default **2**. `generateText` `stopWhen` default `isStepCount(1)`. **`ToolLoopAgent` defaults to 20 steps. `WorkflowAgent.stream()` has no default step limit.** The helper is now `isStepCount` (rules should also accept the older `stepCountIs`) ([generateText](https://ai-sdk.dev/docs/reference/ai-sdk-core/generate-text), [loop control](https://ai-sdk.dev/docs/agents/loop-control)). |
| `@google/genai` 3.9.0 | `interactions.create` (**now the recommended API**), `models.generateContent`, `models.generateContentStream` (legacy, still supported), image generation | `generation_config.max_output_tokens` (Interactions) | README: "Use the Interactions API for new code… `ai.models.generateContent()` is the legacy API" ([README](https://www.npmjs.com/package/@google/genai)). |

**Second wave (after v1.0):** LangChain JS (`@langchain/*` `.invoke`), Bedrock runtime (`InvokeModel`/`Converse`), OpenRouter, Mistral. **Python (S2):** `openai`, `anthropic`, `google-genai`, `langchain`, `litellm`, with FastAPI (578M/month) and Flask (165M/month) as entry points.

### Q4. Which rate-limit and auth libraries to recognise from day one?

npm downloads, last month, and the call to match (from each library's README or docs, read today):

**Rate limits and quotas**

| Library | Downloads | Pattern to recognise | Source |
| --- | --- | --- | --- |
| express-rate-limit | 442M | `rateLimit({...})` used as middleware | [README](https://www.npmjs.com/package/express-rate-limit) |
| rate-limiter-flexible | 22M | `new RateLimiterMemory/RateLimiterRedis(...)`, `.consume(key)` | [README](https://www.npmjs.com/package/rate-limiter-flexible) |
| @upstash/ratelimit | 15M | `new Ratelimit({ limiter: Ratelimit.slidingWindow(...) })`, `ratelimit.limit(identifier)` | [README](https://github.com/upstash/ratelimit-js) |
| @arcjet/next | 0.36M | `tokenBucket(...)`, `aj.protect(req)` | [README](https://www.npmjs.com/package/@arcjet/next) |
| Later | | `@nestjs/throttler` 30M, `@fastify/rate-limit` 24M, `hono-rate-limiter` 6M | |

**Auth**

| Library | Downloads | Pattern to recognise | Source |
| --- | --- | --- | --- |
| better-auth | 89M | `auth.api.getSession({ headers })` | [docs](https://www.better-auth.com/docs/concepts/session-management) |
| @supabase/ssr (+ supabase-js 290M) | 55M | `createServerClient(...)` then `supabase.auth.getUser()` / `getClaims()` | [README](https://www.npmjs.com/package/@supabase/ssr) |
| passport | 47M | `passport.authenticate(...)` middleware | not re-read today |
| next-auth / Auth.js | 39M (+ @auth/core 31M) | `auth()` from the NextAuth config | **not verified today** (docs page renders client-side) |
| @clerk/nextjs | 17M | `await auth()`, `auth.protect()`, `clerkMiddleware()` | [docs](https://clerk.com/docs/reference/nextjs/app-router/auth) |
| firebase-admin | 65M | `verifyIdToken(...)` | **not verified today** |
| Generic JWT | jose 1,060M, jsonwebtoken 368M | `jwtVerify(...)`, `jwt.verify(...)` | not re-read today |

Design point for Phase 2: express-rate-limit and most default configs limit **by IP, not by user**. BK002 says "per-user rate limit or quota". An IP limiter should count as a guard with lower confidence, not as a full per-user limit. PLAN.md does not settle this; see disagreement D9.

### Q5. What does valta-leak detect and what does its report look like?

Answered in section 1.1.

### Q6. Sensible default numbers for typical and heavy use, with a source?

**No citable source exists for per-user request volume in an arbitrary AI app.** The nearest public figure is ChatGPT: about 18 billion messages a week in mid-2025, reported as about 25.7 messages per weekly user per week (**about 3.7 per day**, my arithmetic). That figure comes through secondary aggregators citing the NBER "How People Use ChatGPT" paper, which I did not read directly. OpenAI's own [adoption post](https://openai.com/index/how-chatgpt-adoption-has-expanded) says users send 50% more messages per day six months after sign-up.

Recommendation:

- Keep defaults clearly labelled as assumptions (as M4 already requires), overridable in `.bankrupt.json`.
- Anchor **typical** to the one public figure: about **5 requests/day**.
- Set **heavy** as a stated multiple of typical, for example 20× = **100/day**.
- **Worst case** should never use a default: use the rate limit found in the code, or else print "no upper limit" plus cost per hour at a stated rate (M5).
- PLAN.md's 30/day and 500/day have no source. See D10.

### Q7. Can the scanner ship inside the skill folder so one install command is enough?

**Yes.**

- The [Agent Skills spec](https://agentskills.io/specification) allows `scripts/`, `references/` and `assets/` in a skill directory. Scripts should "be self-contained or clearly document dependencies". `name` must be lowercase and match the folder name (`bankrupt` is valid). Keep `SKILL.md` under 500 lines / 5,000 tokens.
- The [skills CLI](https://github.com/vercel-labs/skills) (`skills@1.10.1`) installs with **`npx skills add <owner>/<repo>`** (optionally `--skill bankrupt -a claude-code`). It discovers `skills/<name>/SKILL.md` and copies **every file in the skill folder** except `metadata.json`, `.git`, `__pycache__` and `__pypackages__`. It needs **Node.js 22.20+**. Supports Claude Code, Codex, Cursor, OpenCode and 75 more.
- So: bundle the scanner and the TypeScript 6 compiler into one file, `skills/bankrupt/scripts/bankrupt.mjs` (about 9 MB from `typescript.js` alone, plus scanner code), with `rules/` and `prices/` copied next to it. No `npm install` at run time and no network.
- The same bundle can be published to npm as `bankrupt` for `npx bankrupt ci` (R6).
- Note: the skills CLI itself **collects anonymous telemetry** unless `DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1` is set. Bankrupt's P5 promise covers Bankrupt, not the installer. The README should say this plainly.

---

## 3. Prices (official pages only, collected 2026-12-11)

All prices are USD. "MTok" means per million tokens. Each row was copied from the linked page on 2026-12-11.

### 3.1 Anthropic

Sources: [pricing](https://platform.claude.com/docs/en/about-claude/pricing) and [models overview](https://platform.claude.com/docs/en/about-claude/models/overview).

| Model (API id) | Input /MTok | Output /MTok | Cache hit /MTok | 5m cache write | Context | Max output |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Fable 5.2 (`claude-fable-5-2`) | $8 | $40 | $0.20 | $10 | 1M | 128K |
| Claude Fable 5.1 | $10 | $50 | $0.25 | $12.50 | 1M | 128K |
| Claude Fable 5 | $10 | $50 | $1 | $12.50 | 1M | 128K |
| Claude Opus 5.5 (`claude-opus-5-5`) | $4 | $20 | $0.20 | $5 | 1M | 128K |
| Claude Opus 5 | $5 | $25 | $0.50 | $6.25 | 1M | 128K |
| Claude Opus 4.8 / 4.7 / 4.6 | $5 | $25 | $0.50 | $6.25 | 1M | 128K |
| Claude Opus 4.5 | $5 | $25 | $0.50 | $6.25 | 200K | 64K |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) | $2 | $10 | $0.10 | $2.50 | 1M | 128K |
| Claude Sonnet 5 | $2 | $10 | $0.20 | $2.50 | 1M | 128K |
| Claude Sonnet 4.6 | $3 | $15 | $0.30 | $3.75 | 1M | 128K |
| Claude Haiku 5.5 (`claude-haiku-5-5`), prompt ≤100K tokens | $0.10 | $0.50 | $0.01 | $0.125 | 1M | 128K |
| Claude Haiku 5.5, prompt >100K tokens | $0.50 | $2.50 | $0.05 | $0.625 | 1M | 128K |
| Claude Haiku 4.5 | $1 | $5 | $0.10 | $1.25 | 200K | 64K |

Notes from the same pages:

- Batch API is 50% off input and output.
- Claude 4.6+ (except Haiku 5.5) get the full 1M context at standard price.
- Haiku 5.5 is priced per request by prompt length.
- `inference_geo: "us"` multiplies all token prices by 1.1x (4.6+).
- Web search costs $10 per 1,000 searches.
- Claude 4.7+ use a tokenizer that produces about 30% more tokens for the same text, which matters for any characters-to-tokens estimate.
- Retired models (Opus 4/4.1, Sonnet 4/4.5) are omitted.

### 3.2 OpenAI

Sources: [pricing](https://developers.openai.com/api/docs/pricing) (platform.openai.com/docs/pricing redirects here) and model pages such as [gpt-6.2-sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol).

Standard tier. "Short" means ≤272K input tokens, "long" means >272K. The threshold is stated once on the page, under the Ultrafast table; the Standard table uses the same short/long columns.

| Model | Input short | Output short | Cached input short | Input long | Output long |
| --- | --- | --- | --- | --- | --- |
| gpt-6.3-astra | $8.00 | $40.00 | $0.40 | $16.00 | $60.00 |
| gpt-6.2-astra | $8.00 | $40.00 | $0.40 | $16.00 | $60.00 |
| gpt-6-astra | $10.00 | $50.00 | $1.00 | $20.00 | $75.00 |
| gpt-6.2-sol | $2.00 | $10.00 | $0.10 | $4.00 | $15.00 |
| gpt-6.1-sol | $2.00 | $10.00 | $0.10 | $4.00 | $15.00 |
| gpt-6-sol | $2.00 | $10.00 | $0.20 | $4.00 | $15.00 |
| gpt-6.1-terra | $1.00 | $5.00 | $0.05 | $2.00 | $7.50 |
| gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.20 | $0.75 |
| gpt-5.6-sol | $5.00 | $30.00 | $0.50 | $10.00 | $45.00 |
| gpt-5.6-terra | $2.00 | $12.00 | $0.20 | $4.00 | $18.00 |
| gpt-5.6-luna | $0.20 | $1.20 | $0.02 | $0.40 | $1.80 |
| gpt-5.5 | $5.00 | $30.00 | $0.50 | $10.00 | $45.00 |
| gpt-5.5-pro | $30.00 | $180.00 | – | $60.00 | $270.00 |
| gpt-5.4 | $2.50 | $15.00 | $0.25 | $5.00 | $22.50 |
| gpt-5.4-mini | $0.75 | $4.50 | $0.075 | – | – |
| gpt-5.4-nano | $0.20 | $1.25 | $0.02 | – | – |
| gpt-4.1 | $2.00 | $8.00 | $0.50 | – | – |
| gpt-4o | $2.50 | $10.00 | $1.25 | – | – |
| gpt-4o-mini | $0.15 | $0.60 | $0.075 | – | – |

Limits (model pages): gpt-6.3-astra, gpt-6.2-sol, gpt-6.1-terra and gpt-6-luna each have a **1,050,000-token context window and 128,000 max output tokens**. Other models' limits were not collected.

Also on the page:

- Fast mode and Ultrafast tiers cost more. Example: Ultrafast gpt-6.2-sol is $6 in / $30 out, and promotional Ultrafast pricing ends 2027-02-28, after which it is 6× Standard.
- Batch and Flex tiers cost less.
- Background requests on GPT-6.x are 30% / 40% below Standard for 2h / 8h windows.

Image generation (per MTok, Standard):

| Model | Image input | Image output | Text input |
| --- | --- | --- | --- |
| gpt-image-2, -2.5-flare/sunburst, -2.6-flare/sunburst | $8.00 | $30.00 | $5.00 |

Cached image input is $2.00 and cached text input $1.25. A per-image price is not stated on the page; it points to the [image cost calculator](https://developers.openai.com/api/docs/guides/image-generation#calculating-costs).

### 3.3 Google Gemini (Developer API, paid tier, Standard)

Sources: [pricing](https://ai.google.dev/gemini-api/docs/pricing) (redirects to aistudio.google.com/docs/pricing) and model pages such as [gemini-4-carbon](https://ai.google.dev/gemini-api/docs/models/gemini-4-carbon).

| Model | Input /MTok | Output /MTok (incl. thinking) | Context | Max output |
| --- | --- | --- | --- | --- |
| gemini-4-carbon | $4.00 | $20.00 | 1,048,576 (unified) | 65,536 default; **up to 1,048,576 with long decode** |
| gemini-4-argon | $4.00 | $20.00 | not collected | not collected |
| gemini-4-neon | $3.00 | $15.00 | 1,048,576 (unified) | 65,536; up to 1,048,576 long decode |
| gemini-4-hydrogen | $1.50 | $7.50 | 1,048,576 (unified) | 65,536; up to 1,048,576 long decode |
| gemini-3.8-flash | **$0.75 through 2026-12-31; $1.50 from 2027-01-01** | **$3.75 through 2026-12-31; $7.50 from 2027-01-01** | 1,048,576 | 65,536 |
| gemini-3.6-flash | same dated change as 3.8 Flash | same | not collected | not collected |
| gemini-3.5-flash-lite | $0.30 | $2.50 | 1,048,576 | 65,536 |
| gemini-3.1-flash-lite | $0.25 (text/image/video), $0.50 audio | $1.50 | not collected | not collected |
| gemini-3.1-pro-preview | $2.00 (≤200K prompt), $4.00 (>200K) | $12.00 (≤200K), $18.00 (>200K) | not collected | not collected |

Notes:

- Gemini 4 Carbon is not on the free tier.
- Grounding with Google Search: 5,000 free requests/month, then $14 per 1,000 (daily cap of 1,500).
- From 2027-01-12, Gemini 4 cache writes cost 1.25× the base input price.
- Nano Banana 3 (image) output is $30/MTok for images, equal per the page to **$0.0336 per 1K image, $0.0504 per 2K, $0.113 per 4K and $0.3402 per 8K**. Its input is $1.50/MTok.

### 3.4 Non-AI services (for S5)

| Service | Price | Source |
| --- | --- | --- |
| Resend (email) | Free $0/mo: 3,000 emails/mo, 100/day. Pro $20/mo: 50,000 emails, extra **$0.90 per 1,000**. Scale $90/mo: 100,000 emails, extra $0.90 per 1,000. | [resend.com/pricing](https://resend.com/pricing) |
| Twilio SMS, US | **$0.0083 per outbound or inbound SMS segment** (long code, toll-free, short code). Plus carrier fees per outbound SMS, e.g. AT&T $0.0035, T-Mobile $0.0045, Verizon $0.005 (long code). MMS outbound $0.022. Failed-message processing fee $0.001. | [twilio.com/en-us/sms/pricing/us](https://www.twilio.com/en-us/sms/pricing/us) |
| AWS S3 Standard, us-east-1 | **$0.023 per GB-month** (first 50 TB). Taken from the official price data feed that the S3 pricing page loads (feed published 2026-12-10), because the page renders prices client-side. Request prices were not extracted. | [aws.amazon.com/s3/pricing](https://aws.amazon.com/s3/pricing/) |
| Cloudflare R2 Standard | $0.0185 per GB-month; Class A ops $4.50 per million; Class B $0.36 per million; egress free | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| Media generation | OpenAI gpt-image and Gemini Nano Banana 3 (above) | above |

Vercel Blob was considered (48M downloads/month), but its pricing page lists only "Regional" with no figures, so it was not collected.

### 3.5 What the price data means for the cost model

- **Prices change on known dates.** Gemini 3.8/3.6 Flash double on 2027-01-01, three weeks from today. Price entries need `effective_from` / `effective_to`, not just one file date.
- **Input price depends on prompt length** for Claude Haiku 5.5 (100K), OpenAI GPT-5.4+ and GPT-6 (272K) and Gemini 3.1 Pro (200K). M3 must support tiered pricing.
- **Worst-case output per call is large.** Without a cap, a call can produce up to 128K tokens (Claude, OpenAI GPT-6) or 1,048,576 with Gemini long decode. Example: Claude Opus 5.5 at 128K output = 128,000 × $20 / 1M = $2.56 for output alone.

---

## 4. Is the name "bankrupt" free?

| Place | Result (2026-12-11) |
| --- | --- |
| **npm** | `bankrupt`: **404, not registered.** Fallbacks `bankrupt-scan` and `costleak` are also unregistered. I did not test whether npm's name-similarity rules would block publishing; only a real publish can confirm that. |
| **GitHub** | `Udaykumar2374/bankrupt` is **free**. The **username `bankrupt` exists** (a user account since 2013, 0 public repos), so a `bankrupt` org or `github.com/bankrupt` is not available. Other repos named `bankrupt` exist (a covert-channel research repo, a Discord bot, games; max 2 stars); none is a cost tool. |
| **skills.sh** | **No skill named `bankrupt`.** The [search API](https://skills.sh/api/search?q=bankrupt) returns 63 fuzzy matches, all on "bankruptcy" (legal skills) or unrelated; the closest has 6 installs. `bankrupt-scan`: no matches. |

Install command, confirmed from the skills CLI docs: `npx skills add Udaykumar2374/bankrupt`, which installs `skills/bankrupt/`.

---

## 5. Where these findings disagree with PLAN.md

| # | PLAN.md says | Finding |
| --- | --- | --- |
| D1 | Part B1: valta-leak linked through a forum post. | Repo is `Valta-hq/valta-leak` (formerly `Billionaire664`). Besides loops and backoff it also flags **hardcoded keys** and **large system prompts in loops**, and prices growing history quadratically. It does **not** catch `while (!done)`, which is PLAN.md's own sample. Its npm release (0.1.0, July) lags the repo. |
| D2 | Part B1: ai-pr-cost-guard is "pattern checks on a diff". | It also scans whole directories, checks timeouts, emits SARIF and ships a GitHub Action. Its README's repo links are broken; the real repo is `andrejpimenov122-lab/ai-pr-cost-guard`. |
| D3 | Part B1: Decepticon at `PurpleAILAB/Decepticon`, "for attacking live endpoints". | Repo is now `BitterSecurity/Decepticon`. The skill also includes a short grep-based source audit. Its main purpose is still red-teaming. |
| D4 | Part B1: the competitor table is complete, and the four gaps were not found in one tool. | Four relevant tools are missing: **llm-authz-audit** (unauth and un-rate-limited LLM endpoints: partial overlap with BK001/BK002 and gap 1), **tokentoll** (static per-call-site cost in CI), **cost-police** (agent skill: runaway risk, metered services, dollar arithmetic; partial overlap with gaps 3 and 4) and **sast-llmdos** (LLM-driven token-cap and loop checks on user-reachable paths). The combination is still unclaimed, but gaps 1, 3 and 4 are each partly covered somewhere. Gap 2 (plan revenue) is fully open. |
| D5 | B8/S1: "real parser" left open. | TypeScript 7 (now `latest` on npm) has **no programmatic API**. The parser must pin **TypeScript 6.0.3**. This dependency risk is not in Part B8's risk table. |
| D6 | S6: entry points are "route handlers and server actions". | Next.js 16 renamed `middleware` to **`proxy`**. Docs say Server Functions are reachable by direct POST and that proxy auth is only optimistic. Rules must treat every `"use server"` export as a door and proxy-only auth as lower confidence. |
| D7 | BK005: "missing max tokens setting". | Anthropic's `max_tokens` is **required**, so "missing" never fires for raw Anthropic calls. The check must be "missing **or** set at or near the model maximum". Gemini 4 long decode allows up to 1,048,576 output tokens. |
| D8 | BK003/BK004 treat loops and retries as unbounded by default. | Current SDK defaults are bounded. OpenAI SDK and AI SDK retry **2×** with backoff. AI SDK `generateText` takes 1 step and `ToolLoopAgent` 20 steps by default. **`WorkflowAgent.stream()` has no default limit.** Rules must know these defaults to avoid false alarms, and must accept both `isStepCount` (v7) and `stepCountIs`. SDK default retries also multiply cost per failed call, which valta-leak models as 2×. |
| D9 | BK002: "per-user rate limit or quota". | The most common limiter (express-rate-limit) limits **by IP** by default. PLAN.md does not say whether an IP limit counts. Recommendation: it counts as a guard, at lower confidence, with a note. |
| D10 | Sample report and assumptions: typical 30 requests/day, heavy 500/day. | No source supports these. The only public anchor is about 3.7 messages per day per weekly ChatGPT user (secondary source). Recommendation: typical 5/day and heavy 100/day, labelled as assumptions; or keep 30/500 but say they are unsourced. **Your decision.** |
| D11 | M1: one dated price file (`prices/2026-12.json`). | Prices change on known future dates (Gemini Flash on 2027-01-01; OpenAI Ultrafast on 2027-03-01; Gemini cache writes on 2027-01-12) and some depend on prompt length. The file needs per-entry effective dates and prompt-length tiers. |
| D12 | S4: AI SDK rules "set in Phase 0". | Google's recommended call is now **`ai.interactions.create()`**; `models.generateContent()` is legacy. Rules need both. Vercel AI SDK is v7. |
| D13 | Part A2: install is `npx skills add <owner>/bankrupt`. | Confirmed, but the skills CLI needs **Node.js ≥22.20** and sends anonymous telemetry by default. The README should say both. The `bankrupt/...` owner is not available on GitHub (that username is taken). |
| D14 | P4: works on macOS, Linux and Windows. | Holds only if the parser is pure JS. This rules out oxc-parser and native tree-sitter for the bundled scanner (WASM tree-sitter is fine for Python later). |

## 6. What I could not verify

- **Auth.js / next-auth** current `auth()` usage and **firebase-admin** `verifyIdToken`: their docs pages render client-side. Patterns are listed from general knowledge, marked unverified.
- **Anthropic TypeScript SDK** default retry count and timeout: not stated in the npm README; the SDK docs were not fetched.
- **`@google/genai`**: the exact cap parameter for legacy `generateContent` (the README shows `max_output_tokens` only for Interactions), and its retry defaults.
- **OpenAI** context and max-output limits for models other than gpt-6.3-astra, gpt-6.2-sol, gpt-6.1-terra and gpt-6-luna. Also whether the 272K short/long threshold applies to the Standard table (stated only under Ultrafast).
- **Gemini** limits for gemini-4-argon, 3.6 Flash, 3.1 Flash-Lite and 3.1 Pro.
- **AWS S3 request prices** and **Vercel Blob** prices (the pages render prices client-side or say only "Regional").
- **Usage defaults:** the NBER ChatGPT paper was not read directly. The 3.7/day figure is derived from secondary summaries.
- **Hono's download count:** whether it is mostly transitive (I inferred this; I did not verify it).
- **npm name-similarity blocking** for `bankrupt`: only a real publish can confirm.
- **GitHub code-search counts** are approximate (legacy code search, file counts, not repos or apps).
- **The Part B1 evidence links** (OWASP 2026 ranking, Dark Reading, The Register, TechSpot, DEV posts) were **not re-checked**. Phase 0 did not ask for it. The Decepticon skill cites the category as "LLM10:2025", which does not confirm PLAN.md's "2026 Top 10, ranked sixth" claim.
- **Competitor accuracy:** no competitor was run. Their capabilities are as described by their READMEs and source code.
