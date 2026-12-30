# How each agent CLI signs in

Read on 2026-12-29. What ghostdev uses of this is in `server/lib/account-catalog.js`.

**Run here** means the command was run on a machine with the CLI installed, and only commands that report: `--help`, `--version` and status. No sign-in, sign-out or prompt was run for this research, and no credential file was opened. **Docs** and **source** mean that the CLI was not installed: the command is what its vendor documents, and nobody has tried it with ghostdev yet.

## Summary

| Agent | Status command | Sign in (another device's browser) | Sign in (browser of the same machine) | Sign out | Key for sessions | Several accounts | Basis |
|---|---|---|---|---|---|---|---|
| Claude Code 2.1.358 | `claude auth status --json` | `claude auth login`, then paste the page's code | the same | `claude auth logout` | `ANTHROPIC_API_KEY` | `CLAUDE_CONFIG_DIR` | run here, docs |
| Codex | `codex login status` | `codex login --device-auth`: type a code on the page | `codex login` (answers on `localhost:1455`) | `codex logout` | none for the interactive program | `CODEX_HOME` | docs, source |
| Antigravity CLI 1.6.5 | `agy login --status` | `agy login --no-browser`, then paste the page's code | `agy login` | `agy logout` | `GEMINI_API_KEY` with `modelProvider: "gemini"` | none documented | run here, docs |
| Gemini CLI (replaced by Antigravity CLI) | none | `/auth` inside the program | the same | none | `GEMINI_API_KEY` | not offered | docs |
| opencode | none | `/connect` inside | the same | none | not offered, see below | none | docs |
| GitHub Copilot CLI | none | `copilot login --device-code` | `copilot login --web-flow` | `/logout` inside | none (it takes GitHub tokens, not keys) | not offered, see below | docs |
| Qwen Code 0.34.0 | none; settings + sign-in file | `/auth` inside | the same | `/logout` inside | `OPENAI_API_KEY`, see below | `QWEN_HOME` | run here, source |
| Kiro CLI | `kiro-cli whoami` | `kiro-cli login --use-device-flow` | `kiro-cli login` | `kiro-cli logout` | not offered, see below | none documented | docs |
| Pi | none; `auth.json` exists | `/login` inside | the same | `/logout` inside | not offered | `PI_CODING_AGENT_DIR` | docs |

## Notes

**Claude Code.** `auth status --json` exits with 0 when signed in and 1 when not. ghostdev reads `loggedIn`, `authMethod`, `email` (or `orgName`) and `subscriptionType`. The terminal prints an address for browsers on other machines; the page then shows a code for "Paste code here". An API key outranks a subscription sign-in, and the first interactive session with one asks to approve it. The documentation gives `CLAUDE_CONFIG_DIR` as the way to keep several accounts. Sources: [authentication](https://code.claude.com/docs/en/authentication), [CLI reference](https://code.claude.com/docs/en/cli-reference), [troubleshooting](https://code.claude.com/docs/en/troubleshoot-install), [environment variables](https://code.claude.com/docs/en/env-vars), `claude auth --help`.

**Codex.** `login status` answers on standard error with exit status 0 or 1. With an API key its sentence includes part of the key, so ghostdev only recognises the sentence and never passes it on. Device codes are marked beta, and an account or workspace may have them turned off. The account name and plan come from `account/read` of `codex app-server`, the interface documented for programs that embed Codex. `CODEX_API_KEY` is documented for `codex exec` only, so there is no key option; `codex login --with-api-key` can be run by hand. `CODEX_HOME` must exist before Codex starts. Sources: [authentication](https://learn.chatgpt.com/docs/auth), [app-server](https://learn.chatgpt.com/docs/app-server), [environment variables](https://learn.chatgpt.com/docs/config-file/environment-variables), `codex-rs/cli/src/login.rs` and `device_code_auth.rs` in [openai/codex](https://github.com/openai/codex).

**Antigravity CLI.** `agy login --status` exits with 0 or 1 and prints "Signed in as ...". The sign-in is kept in the system's keyring, and no variable to move it is documented, so there is one account. `GEMINI_API_KEY` has no effect unless the settings also say `modelProvider: "gemini"`; ghostdev passes that with `--settings`, for the session only. That combination comes from `agy --help` and has not been tried with a real key. Sources: [installation](https://antigravity.google/docs/cli/install), `agy login --help`.

**Gemini CLI.** Not run at all for this research. No status command is documented.

**opencode.** Its sessions share one background server, so a key in the environment of one session would not reach it reliably. Source: [providers](https://opencode.ai/docs/providers/).

**GitHub Copilot CLI.** Credentials go to the system keychain, or to a file where there is none. `COPILOT_HOME` moves the configuration but not the keychain entry, so it does not separate accounts dependably. Source: [Copilot CLI documentation](https://docs.github.com/en/copilot/how-tos/copilot-cli).

**Kiro CLI.** `KIRO_API_KEY` is for headless use and a stored sign-in takes precedence, so a key set here could be ignored without notice. The addresses of organisations with their own sign-in portal are not on the list of links; they are still on the terminal's screen. Source: [authentication](https://kiro.dev/docs/getting-started/authentication/).

**Pi.** With no status command, ghostdev checks whether the documented `auth.json` exists. It says "sign-in saved", not "signed in": the file is not opened, and may hold an expired sign-in.

**Qwen Code.** Run here (0.34.0). The former `qwen auth` command was removed: it now only prints where to go (`/auth` inside the program, or provider environment variables) and points at `/doctor` for status. But `/doctor` runs inside a session, and its Authentication check only names the *configured* type — it does not say whether an OAuth sign-in is live — so there is no status command ghostdev can run. Instead ghostdev reads `security.auth.selectedType` from `~/.qwen/settings.json` (settings, not a credential; only that one field is taken from it, nothing else it holds is kept or passed on) and checks that the sign-in file of that type exists, never opening it: `oauth_creds.json` for `qwen-oauth`, `subscription_credentials.json` for `qwen-subscription`. The CLI refreshes that file on its own, so a saved one is reported as signed in; a revoked or expired one cannot be told apart without opening the file, which is never done. With no chosen type, a saved file of either kind still shows; an API-key type leaves the state unknown, its key being in the environment. Sign-in is `/auth` and sign-out `/logout`, both inside the program (the subscription sign-in is a device code on `chat.qwen.ai`). An API key needs `OPENAI_API_KEY` together with `OPENAI_BASE_URL` and `OPENAI_MODEL` (or `QWEN_MODEL`); Bailian Coding Plan and Token Plan keys use `BAILIAN_CODING_PLAN_API_KEY` / `BAILIAN_TOKEN_PLAN_API_KEY` with their own regional base URLs. Because one stored key alone does not configure Qwen, ghostdev offers no key form for it. `QWEN_HOME` moves the whole configuration, sign-in included, so several accounts are possible. Sources: `qwen --help`, `qwen auth`, and the installed bundle of `@qwen-code/qwen-code` 0.34.0 (`Storage.getGlobalQwenDir`, `getAuthTypeFromEnv`, `QwenSubscriptionSession`, the removed-`auth` notice), [QwenLM/qwen-code](https://github.com/QwenLM/qwen-code).

## Limits

| Source | What it gives | Exposed or inferred |
|---|---|---|
| Claude Code's status line, `rate_limits` | `five_hour`, `seven_day` and `spend_limit`: percentage and reset | exposed |
| Claude Code's `StopFailure` hook, `last_assistant_message` | The sentence a session stops with, such as "You've hit your Fable limit · resets Jan 4": the model and the reset, **no percentage** | inferred from the text |
| `agy usage` | Two groups of models, five-hour and weekly, percentage left and reset | exposed |
| `codex app-server`, `account/rateLimits/read` | Buckets with one or two windows, percentage, length and reset | exposed (docs; not tried with a real account) |

The [status line documentation](https://code.claude.com/docs/en/statusline) lists no entry per model, so how close a model such as Fable is to its limit cannot be known before it is reached. The sentences are listed in the [error reference](https://code.claude.com/docs/en/errors).
