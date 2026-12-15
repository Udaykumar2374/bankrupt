# Contributing

Everything Bankrupt knows about a library is data in `rules/` and `prices/`. Adding a paid service, a sign-in or rate-limit library, or a price is a JSON file or an entry in one, with no change to scanner code. [rules/README.md](rules/README.md) lists every field; this guide shows the steps.

## Before you start

```
git clone https://github.com/Udaykumar2374/bankrupt.git
cd bankrupt
for d in corpus/leaky/* corpus/guarded/*; do (cd "$d" && npm ci --ignore-scripts); done
cd scanner
npm ci
npm test
```

The corpus apps' packages are installed because part of the corpus test scans them with packages present; `--ignore-scripts` runs nothing from them. The apps are fixtures: never run them with real keys.

Every fact in a rule needs a source: an official documentation page, the SDK's own source, or its README. Put the link in the file's `source` or `sources` field. If you could not confirm a default (retries, for example), write `null` and say so in `source`. Do not guess.

When you are done, rebuild the bundled copy the skill ships with, and run the tests again:

```
npm run build:skill
npm test
```

`tests/bundle.test.mjs` fails if you forget the rebuild.

## Worked example: adding a paid service

Mistral's TypeScript SDK, `@mistralai/mistralai`, is not covered yet. Its README shows the client and the two chat calls:

```ts
import { Mistral } from "@mistralai/mistralai";
const mistral = new Mistral({ apiKey: process.env["MISTRAL_API_KEY"] ?? "" });
const result = await mistral.chat.complete({ model: "mistral-large-latest", messages: [...] });
```

**1. Write `rules/services/mistral.json`.**

```json
{
  "service": "mistral",
  "name": "Mistral",
  "kind": "ai",
  "provider": "mistral",
  "package": "@mistralai/mistralai",
  "sources": ["https://github.com/mistralai/client-ts/blob/main/docs/sdks/chat/README.md"],
  "sdk_defaults": { "max_retries": null, "retries_setting": [], "source": "not verified: the SDK's default retry behaviour is not stated in its README" },
  "base_url": ["serverURL"],
  "api_key": ["apiKey"],
  "api_key_env": ["MISTRAL_API_KEY"],
  "hosts": ["api.mistral.ai"],
  "clients": {
    "client": ["@mistralai/mistralai#Mistral new"]
  },
  "calls": [
    { "id": "chat.complete", "callee": ["$client .chat.complete"], "model": "model", "output_cap": ["maxTokens"] },
    { "id": "chat.stream", "callee": ["$client .chat.stream"], "model": "model", "output_cap": ["maxTokens"] }
  ]
}
```

What each part says:

- `clients.client`: a value pattern. `@mistralai/mistralai#Mistral new` means "the `Mistral` export of that package, called with `new`". The name `client` is then usable in calls as `$client`.
- `calls[].callee`: `$client .chat.complete` is the `chat.complete` method on any such client, however the client is passed around.
- `model` and `output_cap`: the settings keys, on the call's first argument, that name the model and cap the output. Without `maxTokens` the call gets a BK005 finding.
- `base_url`, `api_key`, `api_key_env`: where the client's endpoint and key are set, and the environment variable the SDK reads. The scanner uses them to drop calls to a local server and to tell whether the user pays with their own key.
- `hosts`: a `fetch` to these hosts is also a paid call of this service.

The value pattern syntax is in [rules/README.md](rules/README.md#value-patterns).

**2. Check it on a small app.** A route with no sign-in and no cap:

```ts
// app/api/chat/route.ts
import { Mistral } from "@mistralai/mistralai";
const mistral = new Mistral({ apiKey: process.env.MISTRAL_API_KEY ?? "" });
export async function POST(req: Request) {
  const { prompt } = await req.json();
  const result = await mistral.chat.complete({ model: "mistral-large-latest", messages: [{ role: "user", content: prompt }] });
  return Response.json(result);
}
```

The scanner, with the new file, reports:

```
Verdict: HIGH RISK   (2 confirmed findings: 1 Critical, 1 High; none needs review)
  F1  CRITICAL  BK001  Paid call reachable without sign-in: app/api/chat/route.ts:6  <- /api/chat
      not priced: mistral-large-latest is not in prices/2026-12.json, so its price is unknown
  F2  HIGH  BK005  No real cap on output length: app/api/chat/route.ts:6  <- /api/chat
      not priced: mistral-large-latest is not in prices/2026-12.json, so its price is unknown
```

The findings are found but not priced. Step 3 fixes that.

**3. Add the model and its price** (next two sections), then add a test to `scanner/tests/` that writes a small project with `writeProject` from `tests/helpers.mjs` and checks the findings. The existing service tests are good templates.

## Adding a price

Prices live in `prices/YYYY-MM.json`; the newest file is used. One entry per model, in USD per million tokens, copied from the provider's official pricing page on the day you read it. This entry is already in `prices/2026-12.json`:

```json
{ "provider": "openai", "model": "gpt-4o-mini", "effective_from": "2026-12-11", "effective_to": null,
  "tiers": [{ "max_prompt_tokens": null, "input": 0.15, "output": 0.6 }],
  "source": "https://developers.openai.com/api/docs/pricing" }
```

- `model` is the id as written in code, or the `rules/models.json` id it maps to.
- `effective_from` is the day you read the price; `effective_to` is `null` unless the page announces an end date.
- `tiers` handles prices that change with prompt length: the first tier whose `max_prompt_tokens` is at least the prompt applies; `null` means no bound.
- `source` must be the provider's own pricing page. Third-party price lists are not accepted.

The model's maximum output, used when the code sets no cap, goes in `rules/models.json`, with its own source:

```json
{ "provider": "anthropic", "id": "claude-sonnet-5-5", "aliases": ["claude-sonnet-5.5"], "max_output_tokens": 128000, "source": "https://platform.claude.com/docs/en/about-claude/models/overview" }
```

## Adding a guard pattern

Sign-in checks are in `rules/guards/auth.json`, rate limits in `rules/guards/rate-limit.json`. This entry is already in `auth.json`:

```json
{
  "library": "better-auth",
  "callee": ["better-auth#betterAuth call .api.getSession"],
  "check": "result",
  "source": "https://www.better-auth.com/docs/concepts/session-management"
}
```

- `callee`: the call that checks sign-in, as a value pattern: the result of calling `betterAuth(...)`, then `.api.getSession(...)` on it.
- `check`: `result` when the code must test what the call returns and leave (return, throw, redirect); `throws` when the call itself throws on failure. Add `"await": true` when the call only stops the request if it is awaited.

A rate limiter also says where its key is and where its limit is written, so the scanner can tell a per-user limit from a per-IP one and price the worst case. This entry is already in `rate-limit.json`:

```json
{
  "library": "@upstash/ratelimit",
  "callee": ["@upstash/ratelimit#Ratelimit new .limit"],
  "check": "result",
  "await": true,
  "key": { "arg": 0 },
  "limit": { "constructor_option": "limiter", "count_arg": 0, "window_arg": 1 },
  "source": "https://github.com/upstash/ratelimit-js"
}
```

`key.arg` is the argument that holds the key. `limit` reads the count and window from `new Ratelimit({ limiter: Ratelimit.slidingWindow(20, "1 m") })`. Only constants are read.

A check that lives in your own app's code, not in a library, needs no rule: declare it in your project's `.bankrupt.json`:

```json
{ "guards": [{ "function": "lib/auth.ts#requireUser", "type": "auth" }] }
```

## Pull requests

- One service, library or price update per pull request, with its sources.
- Include a test, and the output of `npm test`.
- Never include code, names or paths from a real app you scanned. Write a small fixture that shows the same pattern.
