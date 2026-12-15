# Rules

Everything the scanner knows about a library lives here, as data. Adding a service,
a framework or a guard library means adding or editing a file in this folder, not
changing scanner code.

| Folder or file | What it holds |
| --- | --- |
| `services/*.json` | One file per paid service: the calls that cost money, where their model and output cap are set, and SDK defaults (retries, loop step limits). |
| `frameworks/*.json` | How each framework exposes doors (entry points): file conventions, route methods, exit calls. |
| `guards/auth.json` | Sign-in checks. |
| `guards/rate-limit.json` | Rate limiters and quotas, and how to tell whether a limit is keyed by user or by IP. |
| `guards/loops.json` | What bounds a loop besides a counter (time sources). |
| `guards/review.json` | Calls that are never guards (request parsing, validation, the AI SDK itself), and what a refusal looks like: `refuse_status` (401, 402, 403, 429), `refuse_exits` (`unauthorized()`, `forbidden()`) and `refuse_words` (errors, messages, components and redirects that name sign-in or a limit). `transparent_wrappers` are calls that return the function they are given (React `cache(fn)`), so a guard inside `fn` is read through them. Any other awaited call whose result leads to a refusal makes a finding needs-review; a 404, 400 or `notFound()` exit never does. |
| `models.json` | Output limits per model, used by BK005. Copied from the providers' pages in Phase 0. |
| `leaks.json` | Title, severity and one-line fix for each leak type. |
| `languages.json` | Which files are scanned, which are reported as unsupported, which folders are ignored, and `ignore_files`: globs for test and script files that are never scanned (counted in the `ignored-files` skip). |
| `endpoints.json` | `local_hosts`: base-URL hosts that are local and not billed. `env_reads`: value patterns that read an environment variable (`global#process .env`), used to name the variable behind a base URL. `user_key_words`: a regular expression for names that mark a value as a user's own record or settings (`user`, `account`, `workspace`, `byok`), used to decide who pays for a call. |

## Value patterns

Calls and values are matched by where the value comes from, traced through the code
with the TypeScript compiler, not by the text of the call. A pattern is a list of
steps separated by spaces:

| Step | Meaning | Example |
| --- | --- | --- |
| `module#export` | An import from a package. `default` is the default import; `a\|b` means either. | `openai#default\|OpenAI` |
| `global#Name` | A global that is not imported. | `global#Date` |
| `$name` | A client defined in the same file's `clients` section. | `$client` |
| `new` | Constructed with `new`. | `openai#OpenAI new` |
| `call` | Called. | `better-auth#betterAuth call` |
| `.a.b` | Property access; each part may be `x\|y`. | `.responses.create` |
| `argN` | The Nth argument of the call before it (a callback). | `arg0` |
| `paramN` | The Nth parameter of that callback. | `param0` |

Example: `@clerk/nextjs/server#clerkMiddleware arg0 param0 .protect` is the `protect`
method of the first parameter of the callback passed to `clerkMiddleware(...)`.

`import * as x from "m"` and `require("m")` are normalised, so `m#* .name` is matched as
`m#name`, and `new m#*` as `new m#default`.

## Service call fields

| Field | Meaning |
| --- | --- |
| `id` | Name of the call, used in reports. |
| `callee` | Value patterns for the function being called. |
| `config_arg` | Which argument holds the request settings (default 0). |
| `settings_from` | `["call"]`, `["call", "constructor"]` (agents take settings from `new Agent({...})` too), or `["chain"]`: settings come from earlier calls on the way to the client, named in `chain_settings` (legacy Gemini: `getGenerativeModel({...})`, `startChat({...})`), nearest first. |
| `model` | Settings key that names the model. |
| `output_cap` | Settings keys (dotted paths) that cap output tokens; `null` when the call has no output cap (embeddings, images). |
| `base_url` | Settings keys (dotted paths) on the client constructor or model factory that set the API base URL. A constant local URL drops the call (`local-endpoint` skip); any other constant URL is a custom endpoint with no price; a URL from an environment variable is unknown: no price and one severity level lower. |
| `api_key` | Settings keys on the client constructor or model factory that hold the API key (`apiKey`). `api_key_arg` instead names the argument that holds it (legacy Gemini `new GoogleGenerativeAI(key)`). |
| `api_key_env` | The environment variables the SDK reads when no key is given (`OPENAI_API_KEY`). See "Who pays" below. |
| `cap_required` | `true` when the API rejects a call without a cap (Anthropic `max_tokens`), so a missing cap is not a finding. |
| `loop` | For calls that run a tool loop: the stop option and the SDK's default step limit (`null` means no limit). |

A service file also has `sdk_defaults`: `max_retries` (how many times the SDK retries a failed call by default; `null` when not verified, and then the cost model counts no retries), `retries_setting` (settings keys that override it, such as `maxRetries`) and `source`. The cost model counts every retry at the high end of each per-call range.

A service file may also list `hosts`: the provider's API hosts. A `fetch` call whose URL (a constant, or the constant start of a template) is on one of them is a paid call of that service, with no settings read.

### Who pays

The scanner follows the API key a client is built with to every value it can take. A key that is an environment
variable or a constant, or no key at all (the SDK then reads `api_key_env`), is the owner's: the call is checked as
usual. A key that comes only from the request (body, headers, a server function's argument) is the caller's own:
the call is not the owner's cost, is listed in the `user-key` skip and is not checked, unless the project also names
one of `api_key_env`, which the SDK would fall back to. A key read from what looks like a user's record or settings
(`user_key_words`), or a request key with that fallback, makes the call's findings needs-review on one "who pays"
item, decided in `.bankrupt.json` `"user_pays": [{ "ref": "<item ref>", "reason": "..." }]` (the findings move to
accepted) or `"not_guards"` (the owner pays; the findings stand).

## Guard fields

| Field | Meaning |
| --- | --- |
| `callee` | The guard is a call. |
| `middleware` | The guard is a value used as Express middleware. |
| `value` | The guard is a value handed to code by a wrapper (Auth.js `req.auth`). |
| `check` | `result`: the code must test the result and leave (return, throw, redirect). `throws`: the call throws when the check fails. |
| `await` | For `throws` guards that return a promise: the call only stops the request if it is awaited. |
| `callback_reports` | For `throws` guards: `true` when, given a callback argument, the call reports the failure to the callback and throws nothing (`jwt.verify(token, key, cb)`), so it is not a guard. |
| `key` | Rate limits only: where the limit key is (`arg`, `option`), and what it defaults to. |
| `limit` | Rate limits only: where the number of requests and the window are written, for the worst-case cost. `constructor_option` + `count_arg` + `window_arg`: a call in a constructor option (Upstash `limiter: Ratelimit.slidingWindow(20, "1 m")`). `constructor_options` + `count` + `window_seconds`: constructor option names (rate-limiter-flexible `points`, `duration`). `options` + `count` + `window_ms`: option names on the call itself (express-rate-limit). Only constants are read; library defaults are not assumed. |

`guards/review.json` `not_guard_modules` lists packages whose calls are never review lines: request parsing, validation, the AI SDK, error reporters and request-info readers. A call into any other package that is handed the incoming request, its headers or its body before the paid call makes BK001 and BK002 on that path needs-review.

## Prices

`prices/YYYY-MM.json` (the newest file is used) holds token prices in USD per 1M tokens. Each entry has `provider`, `model` (the id the scanner reads from code, or the `rules/models.json` id it maps to), `effective_from`, `effective_to` (inclusive, `null` for no end), `tiers` (by prompt length: `max_prompt_tokens`, `input`, `output`; the first tier whose `max_prompt_tokens` is at least the assumed input applies, `null` means no bound) and `source` (the provider's official pricing page). The report prices each call at the entry in effect on the scan date. A model with no entry gets no dollar figure. The model's maximum output, used when the code sets no cap, comes from `rules/models.json`.

## Next.js action clients

`frameworks/nextjs.json` `action_clients` describes clients such as next-safe-action: `client` (value pattern of the client factory), `middleware_method` (`use`), `action_methods` (`action`) and `next` (the callback each middleware calls to go on). A check before `next()` in any middleware of the chain guards every action built on the client. A client can be declared in `.bankrupt.json` `guards` by its variable, for example `lib/safe-action.ts#actionClient`.

## Project settings: `.bankrupt.json` endpoints

A project can say what an environment-driven base URL points at:

```json
{ "endpoints": { "OLLAMA_BASE_URL": "local", "AZURE_OPENAI_ENDPOINT": "billed" } }
```

A key is an environment variable name or the file that builds the client. `local`
drops the calls; `billed` restores normal severity (still with no price, since the
provider is not known). Any other value is reported as a config problem.

## Project settings: `.bankrupt.json` usage and plans

```json
{
  "usage": { "typical_per_day": 5, "heavy_per_day": 100, "input_tokens": 1000, "calls_per_second": 1 },
  "plans": [{ "name": "Free", "price": 0 }, { "name": "Pro", "price": 19 }]
}
```

`usage` replaces the cost model's assumptions (the values shown are the defaults): requests per user per day for typical and heavy use, input tokens per request, and the stated rate used for "no upper limit" paths. `plans` gives what a user pays per month, in USD; the report compares each plan with the typical, heavy and worst-case cost. Bad entries are reported as config errors and the defaults are used.
