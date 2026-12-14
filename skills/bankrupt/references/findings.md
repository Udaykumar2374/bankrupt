# Leak types

| ID | Leak | Why it costs money | Fix |
| --- | --- | --- | --- |
| BK001 | Paid call reachable without sign-in | Anyone on the internet, or a script, can call it as often as they like. | Check the session in the handler, before the paid call; return 401 when there is none. A check only in `proxy.ts` is not enough. |
| BK002 | No per-user rate limit or quota on a paid path | One signed-in user (or a stolen account) can call it without limit. A limit keyed by IP is weaker: it is reported one level lower. | Rate limit or quota keyed by the signed-in user's id, checked before the paid call. |
| BK003 | Paid call inside a loop with no upper bound | One request can run the paid call any number of times. | Bound the loop (for example `turns < 10`), or use the SDK's step limit. |
| BK004 | Retries with no maximum | The app sends the same request again after an error or after rejecting the answer, with no limit. A rejected answer was billed, so each retry after one costs a full call and one request has no upper limit. SDK default retries are bounded and are not findings. | Retry at most a few times with backoff, then give up. A bounded retry after billed answers is priced into the request's ceiling. |
| BK005 | No real output cap | Each call can produce up to the model's maximum output. High when the same call has no per-user limit; otherwise Low (worth tightening). | Set an output cap sized to the feature, well below the model's maximum. |

Severity: Critical and High raise the verdict; Low never does. Confirmed findings were traced end to end; needs-review findings depend on code the scanner cannot judge and list the lines to read.

| BK009 | Provider key exposed to the browser | A provider client or key in browser code (a `"use client"` file or a file it imports), a `NEXT_PUBLIC_` variable holding a provider key, or `dangerouslyAllowBrowser`. Anyone can copy the key and call the provider directly, with any model: no sign-in or limit in the app applies. Not priced: no upper limit. | Make the call in a route or server action with sign-in and a per-user limit; keep the key in a server-only variable; rotate the exposed key. |

After v1, not detected: BK006 input size, BK007 user-chosen model, BK008 fan-out, BK010 to BK014.
