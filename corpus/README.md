# Test corpus

Sample apps for measuring the scanner. They are fixtures: never install their dependencies with real keys, never run them against real providers. Every key in `.env.example` is a placeholder.

- `leaky/<app>/`: apps with planted money leaks.
- `guarded/<app>/`: the same apps with every planted leak fixed. They must produce zero Critical or High findings.
- `verdicts/medium-risk/`, `verdicts/low-risk/`: two small apps for the report's layout, whose only confirmed finding is High (a limit keyed by IP address) and Medium (the same, on a client whose base URL is set at run time, its review item settled in `.bankrupt.json`). Not labelled; not part of the accuracy figures.
- `labels.json`: every planted leak (file, line, rule, severity, confidence) and every expected non-finding. Written before any detection code.
- `check-labels.mjs`: checks that each labelled line exists and holds its snippet, that each rule in scope is planted at least twice, and that keys are placeholders. Run `node corpus/check-labels.mjs` after editing any corpus file.

| App | Framework | SDK | Auth | Rate limit |
| --- | --- | --- | --- | --- |
| quill | Next.js 16 App Router | Vercel AI SDK v7 (`@ai-sdk/anthropic`, `@ai-sdk/openai`) | better-auth | @upstash/ratelimit |
| docbot | Next.js 16 App Router + `proxy.ts` | `@google/genai` | Clerk | @upstash/ratelimit |
| ticketdesk | Express 5 | `@anthropic-ai/sdk` | jose JWT | express-rate-limit |
| cvforge | Express 5 | `openai` (Responses API) | Supabase | rate-limiter-flexible |

Dependencies whose current version was not checked in Phase 0 are listed as `latest`. The apps have not been installed or type-checked.
