# Qwen Code: usage and limits, without secrets

Checked on **2026-12-29** against Qwen Code **0.34.0** (the installed CLI,
`@qwen-code/qwen-code`), its bundled source, the official documentation site and the
published free-tier numbers. Nothing here reads a credential: the sources are the CLI's
own usage records, its help text and public pages.

## What the CLI records locally (read by ghostdev)

Qwen Code keeps two files under `~/.qwen/usage/` when
`privacy.usageStatisticsEnabled` is on (its default; Settings > Privacy). Both are plain
usage records, not credentials.

### 1. The token ledger: `token-usage-YYYY-MM.jsonl`

One JSON line per API request, appended as the CLI works. Fields (schema version 1,
verified against a live file on this machine):

| Field | Meaning |
|---|---|
| `timestamp` | UTC ISO time of the request |
| `localDate`, `localMonth` | the local day (`YYYY-MM-DD`) and month the CLI filed it under |
| `sessionId`, `executionId` | the CLI's own session and execution ids |
| `model` | the model that answered (e.g. `qwen4-max`) |
| `authType` | `qwen-oauth`, `qwen-subscription`, `openai`, … |
| `source` | `main`, or a subagent/tool source |
| `inputTokens`, `outputTokens`, `cachedTokens`, `thoughtsTokens`, `totalTokens` | token counts |
| `apiDurationMs` | how long the API call took |

ghostdev counts **requests used today** (lines whose `localDate` is today) and **tokens
today** from this file. The `sessionId` is the CLI's own: ghostdev cannot join it to one
of its sessions (Qwen Code reports no session id to ghostdev), so per-session tokens are
not shown — only the machine-wide day count.

### 2. The quota windows: `quota-windows.json`

Written when the CLI sees a quota signal, from **API response headers** or from a
**quota error**. Schema version 1, `{ windows: [...] }`, each window:

| Field | Meaning |
|---|---|
| `id` | `provider\|model\|window` |
| `provider`, `model?`, `tier?` | whose quota, which model, which plan tier |
| `window` | `5h`, `7d`, `requests`, `tokens`, `input_tokens`, `output_tokens`, `daily`, `weekly`, `monthly`, `cooldown` |
| `label?` | e.g. "5-hour", "7-day", "Requests", "Rate limit cooldown" |
| `utilization?` | fraction used, 0 to 1 |
| `remaining?`, `limit?`, `unit?` | counts when the headers give them (`requests` or `tokens`) |
| `status` | `normal`, `warning` (≥ 0.7), `critical` (≥ 0.9), `exhausted` (≥ 1 or rejected), `throttled` |
| `resetAt?` | ISO time the window resets |
| `observedAt` | ISO time the signal was seen |
| `source` | `ratelimit_headers`, `quota_message`, `retry_after`, … |

The headers it reads are the Anthropic-style rate-limit ones the Qwen service sends:
`anthropic-ratelimit-unified-5h-utilization/-reset/-status`, the same with `7d`, and the
`anthropic-ratelimit-requests/-tokens/-input-tokens/-output-tokens` limit/remaining/reset
buckets. A window with a `resetAt` is kept until it resets; one without is kept 24 h from
`observedAt`. These are **reported limits**: the service said them, through the CLI.

## Commands that show usage

- **`/stats`** (alias **`/usage`**) — "Show usage statistics dashboard." Arguments:
  `[model|tools|skills|daily|monthly|export]`. Interactive: a dashboard of the token
  ledger (per model, per day, heatmap). In non-interactive mode it prints the session's
  token metrics as text. It reads the same ledger; it reports no account quota.
- **`qwen serve`** (experimental local HTTP daemon) exposes **`GET /usage/dashboard`**
  (`range=today|week|month`, `date`, `heatmapDays`, `refresh`) with the aggregated ledger
  and the active `quotaWindows`, plus `/usage/dashboard/progress`. ghostdev reads the
  files directly instead: no daemon has to be running.
- **Telemetry** (`telemetry.enabled`, `telemetry.target=local`, `telemetry.outfile`,
  deprecated `--telemetry-*` flags) can write OTLP logs locally; it is off by default and
  is not needed for the meters.

## The quotas themselves

- **Qwen OAuth free tier (historical).** Published with the CLI in 2025: **2,000 requests
  per day, 60 requests per minute**, no token limit. The CLI's own error text now says:
  *"Qwen OAuth free tier has been discontinued as of 2026-04-15."* ghostdev therefore
  applies the 2,000/day figure **only as a labelled estimate** for records whose
  `authType` is the legacy `qwen-oauth` free tier; it is not applied to subscriptions.
- **Qwen OAuth today = a subscription.** `/auth` > "Qwen Account with Subscription" uses
  a **Plus or Pro** plan from chat.qwen.ai. The docs say "usage is subject to your
  subscription plan" and give **no published numbers**; the quota windows above are the
  only reported source. The daily reset of a counted day is local midnight.
- **API keys (OpenAI-compatible / DashScope).** Billed per token, separately from any
  subscription. DashScope's **Coding Plan** (`sk-sp-` keys,
  `coding.dashscope.aliyuncs.com`) includes a weekly quota; the **Token Plan** a monthly
  credit quota. No local number is published for either; the same header/error quota
  windows apply when the service sends them.

## The sentences a quota stop prints

Recognised by ghostdev to mark a limit **reached** (as Claude's "You've hit your … limit"
is):

- `Quota exhausted: <detail>` — the CLI's prefix for a quota-exhausted error.
- `Qwen OAuth free tier has been discontinued as of 2026-04-15. …`
- DashScope: `Free allocated quota exceeded`, `Allocated quota exceeded`
  (`Throttling.AllocationQuota`), `insufficient_quota`.
- Rate limit: HTTP 429, `Requests rate limit exceeded`, `Throttling.RateQuota`,
  `rate limit reached`.

Reset times in those messages come as `resets at 2026-12-30T00:00:00Z` (ISO) or
`resets 12-30 00:00 UTC`; the window is named with the words `5-hour`/`5h`, `7-day`/`7d`,
`weekly`, `daily`, `monthly`. A successful later request (a new ledger line) proves the
quota is available again and lifts a reached mark that had no reset.

## The mark

No Qwen logo file with terms that cover this use was found (checked 2026-12-29): the
Qwen/Alibaba brand pages offer no press kit with a licence for a third-party interface,
and `docs/brand-assets.md` already lists Qwen Code among the services shown as letters.
The meter shows **Qw** in a neutral box next to the name, per that rule.

## Sources

- Installed CLI 0.34.0: `qwen --help`, `qwen sessions --help`; bundled source
  (`usage-stats`, quota-window and retry chunks) for the file schemas, header names,
  thresholds and error texts quoted above.
- A live `~/.qwen/usage/token-usage-2026-12.jsonl` on this machine (structure only).
- <https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/> (updated
  2026-12-17): subscription sign-in, "usage is subject to your subscription plan",
  Coding Plan and Token Plan, `qwen auth` removal.
- <https://github.com/QwenLM/qwen-code> README: multi-protocol providers, `/auth`.
- The 2025 free-tier numbers as published with the CLI and reported by its users:
  <https://www.reddit.com/r/LocalLLaMA/comments/1mu0djr/qwen_code_cli_has_generous_free_usage_option/>.