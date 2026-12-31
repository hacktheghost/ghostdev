# Agent parity

What ghostdev can do with each agent CLI, and where that is decided in the code. Audit of 2026-12-29: [Before](#before) was written before anything was changed, [After](#after) once it was.

**yes**: works from a documented source. **partial**: works, with the limit given. **no**: not there.

## Before

| Capability | Claude Code | Codex | Antigravity | opencode | Custom | Decided in |
|---|---|---|---|---|---|---|
| Detection and version | yes | yes | yes (no "latest") | yes | detection only | `agents.js` `setup`, `agent-versions.js` |
| Install or update hint | yes | yes | yes | install only | no | same |
| Launch with a prompt | argument | argument | `--prompt-interactive` | `--prompt` | argument, option or stdin | `agents.js` `buildCommand` (`--` by agent id) |
| Choose a model | free text | free text | free text | free text; the option is not on the root command | if `modelArg` is set | dialogs test `def.id === 'claude'` in four places |
| List models | no | no | no | no | no | nowhere |
| Change model in a session | by hand | by hand | by hand | by hand | by hand | nowhere |
| Permission modes | 3 | 3 | 3 (`manual` adds nothing) | `yolo` only has an effect | if defined | `permissionModes` |
| Resume after a restart | the exact conversation | latest in the folder | latest in the folder | latest | if defined | `resumeSessionArgs` (Claude only), `restore.js` |
| State: working, finished | yes, hooks | partial: "the screen moved" | partial: same | partial: same | partial, or hooks | `sessions.js` `judge` |
| State: waits for approval or answer | yes, hooks | **no: looks finished** | **no: looks finished** | **no: looks finished** | hooks only | `sessions.js` `judge` |
| State: error | yes, `StopFailure` | exit code only | exit code only | exit code only | exit code only | `hook-state.js`, `exitState` |
| Chat view | yes | no | yes | no | hooks, or the command is `agy` | `chat/adapters.js`; repeated in `web/js/chat/model.js` |
| Approvals and questions as cards | yes | no | question shown, no approval | no | hooks only | `chat.js` `pendingOf` |
| Usage limits | yes, status line | no | yes, `agy usage` | no | no | `usage.js`, `usage-antigravity.js` |
| Context and cost of a session | yes | no | no | no | hooks only | `usage.js` `sessionUsage` |
| Tokens per turn | yes | no | yes | no | no | chat adapters |
| Trust in a new worktree | not needed | not handled | yes, session only | not needed | if the command is `agy` or `gemini` | `agent-trust.js`, by id and by name |
| Message while idle | typed when the input box is empty | typed after 4 quiet seconds; a draft is not seen | same | same | same | `delivery.js`, `typing-guard.js` |
| Message while busy | queued | queued | queued | queued | queued | `delivery.js` |
| Message marked as read | yes | **never** | **never** | **never** | hooks only | `onPrompt`, hooks only |
| Crew lead or member | yes | yes; coordination commands ask | yes; same | yes; same | yes | `hook-settings.js` allow rules |
| File-change events | per tool | when output stops | when output stops | when output stops | as its state | `changes.js`, `watchOutput` |
| Stopped by a usage limit | shown as an error | no | no | no | no | nowhere |
| Hand a task to another agent | no | no | no | no | no | nowhere |

## What was uneven

1. **An approval looked like a finished turn** in every agent but Claude Code: no notice, no "needs you", and the guard before typing was all that stopped a message from answering the dialog.
2. **Knowledge about agents was spread by name**: `--` before a prompt, folder trust, the model field (four copies of one test), the chat adapter (server and browser), the paste guard.
3. **Messages to other agents were never "read"**, because only hooks reported the start of a turn.
4. **Models were free text**: a wrong name was found out by the agent, after the workspace existed.
5. **Nothing led from one agent to another.** Fan-out compares fresh starts and crews delegate new work; a task under way could not change hands.

## After

What an agent can do is declared once, with the agent (`BUILTINS` in `server/lib/agents.js`), read through `server/lib/agent-traits.js` and served as `capabilities` by `GET /agents`. The interface asks `can(agent, what)` (`web/js/agents/model.js`) and shows the reason when the answer is no. A custom agent whose command is a known CLI inherits what that CLI can do.

| Capability | Claude Code | Codex | Antigravity | opencode | Gemini, Copilot, Qwen, Kiro, Pi | Custom |
|---|---|---|---|---|---|---|
| Launch with a prompt | yes | yes | yes | yes | yes | yes |
| Choose a model at launch | yes, list | yes, list | yes, list | no: its interface takes no `--model` | yes, typed name | with `modelArg` |
| Where the list comes from | the CLI, else table | `codex debug models`, else table | `agy models`, else table | `opencode models` | Qwen: the CLI, else table; the others none | as the CLI it runs |
| Change model in a session | yes, `/model NAME`; also becomes its default | yes, opens its picker | yes, opens its picker; also becomes its default | yes, opens its picker | Qwen: yes, also becomes its default (not tried); the others no | as the CLI it runs |
| Resume after a restart | the conversation | the conversation | the conversation | latest | Qwen, Copilot, Pi: the conversation, from the versions in [resume.md](../resume.md); Gemini, Kiro: latest | if defined |
| State: working, finished | yes, hooks | yes, session log | yes, session log | partial: screen | partial: "the screen moved" | hooks, or as the CLI it runs |
| State: waits for approval | yes, hooks | yes, screen pattern | partial: general patterns | yes, screen pattern | partial: general patterns | same |
| State: stopped by a limit | yes | yes, session log | partial: usage only | no | no | same |
| Chat view | yes | yes | yes | no: conversations are in the database of its server | no: no documented record | as the CLI it runs |
| Approvals as cards | yes | no: answered in the terminal | no: same | no: same | no: same | hooks only |
| Limits of the account | yes | yes, from its session log | yes | no | no | no |
| Context of a session | yes | yes | no | no | no | hooks only |
| Trust in a new worktree | not needed | yes, session only | yes, session only | not needed | Gemini, session only | as the CLI it runs |
| Message: waits, delivered, read | yes | yes | yes | delivered; read when the screen shows it work | delivered | same |
| Continue with, review, send back | yes | yes | yes | yes; its answer is read from the terminal | same as opencode | same |
| File-change events | per tool | when output stops | when output stops | when output stops | when output stops | as its state |

Still by name, on purpose: how an agent looks (`MARKS` in `web/js/agents/model.js`), and the commit-message helper (`server/modules/git/ai.js`), which runs `claude -p` unless `GHOSTDEV_AI_CMD` says otherwise.

## Models and what they can do

As of 2026-12-29. Sources, and what was read live: [research/model-capabilities.md](../research/model-capabilities.md). **?** is not known. Served by `GET /agents/models` (per model) and as `capabilities.features` by `GET /agents` (per agent).

| Agent | Model | Listed for the account | Context | Largest answer | Images | Tools | Thinking | Speed | API price, in / out | Limit |
|---|---|---|---|---|---|---|---|---|---|---|
| Claude Code | Fable 5.2 | yes | 1M | 128k | yes | yes | low to max | moderate | $8 / $40 | its own |
| Claude Code | Opus 5.6 | yes | 1M | 128k | yes | yes | low to max | moderate | $4 / $20 | shared |
| Claude Code | Sonnet 5.6 | yes | 1M | 128k | yes | yes | low to max | fast | $2 / $10 | shared |
| Claude Code | Haiku 5.5 | yes | 1M | 128k | yes | yes | low to max | fastest | $0.10 / $0.50 | shared |
| Antigravity | Gemini Neon | yes | 512k | ? | yes | yes | low to xhigh | ? | $3 / $15 | Gemini |
| Antigravity | Gemini Carbon | yes | ? | ? | yes | yes | low to high | ? | $4 / $20 | Gemini |
| Antigravity | Gemini Helium | yes | 512k | ? | yes | yes | low to xhigh | ? | $1.50 / $7.50 | Gemini |
| Antigravity | Gemini Hydrogen | yes | ? | ? | yes | yes | low to xhigh | ? | $1.50 / $7.50 | Gemini |
| Antigravity | Orchestrator (Neon, Carbon) | yes | ? | ? | ? | ? | ? | ? | ? | Gemini |
| Antigravity | Claude Opus 5.5 | yes | ? | ? | yes | yes | low to high | ? | $4 / $20 | Claude and GPT |
| Antigravity | Claude Sonnet 5.5 | yes | ? | ? | yes | yes | low to high | ? | $2 / $10 | Claude and GPT |
| Qwen Code | Qwen4-Max | yes | 1M | 262k | yes | yes | low, high, xhigh | ? | $1.50 / $4.50 | ? |
| Qwen Code | Qwen3.8-Max | yes | 1M | 131k | yes | yes | ? | ? | $2 / $6 | ? |
| Qwen Code | Qwen3.8-Flash | yes | 1M | 131k | yes | yes | ? | ? | $0.15 / $0.47 | ? |

Claude Code also listed Opus 5.5 to 4.6, Sonnet 5.5 to 4.6, Fable 5.1 and 5, and Haiku 4.5.

| Agent | Paste an image | MCP | Subagents | Plan mode | Sandbox | Web search | Image generation | Limits read from |
|---|---|---|---|---|---|---|---|---|
| Claude Code | yes | yes | yes | yes | yes | yes | no | status line |
| Antigravity | ? | yes | yes | yes | yes | yes | yes | `agy usage` |
| Qwen Code | yes | yes | yes | yes | yes | yes, with a plan or key | yes, once an image model is set up | not yet |
| Others | ? | ? | ? | ? | ? | ? | ? | Codex: its session log |

## Sources

Read on 2026-12-29. Nothing below was tried against a real Codex, opencode or Gemini CLI: none was installed. Claude Code 2.1.358 and Antigravity CLI 1.6.5 were only asked for their version and help.

| Agent | What | Where |
|---|---|---|
| Codex | Rollout files `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`: `session_meta`, `turn_context`, `event_msg` (`task_started`, `task_complete`, `token_count` with `rate_limits`), `response_item` | `codex-rs/rollout`, `codex-rs/protocol`, `codex-rs/history` in github.com/openai/codex. **OpenAI does not promise this format** |
| Codex | Limit error `usage_limit_exceeded`; approval dialog texts; model catalogue | `codex-rs/protocol/src/error.rs`; `approval_modal_*.snap` in `codex-rs/tui`; `codex-rs/models-manager/models.json` |
| Codex | Hooks are not used: they need a trust review, and the option that skips it would also run other hooks | `codex-rs` |
| opencode | Options of the interface (`--prompt`, `--continue`, `--session`, `--auto`; no `--model`), dialog and busy texts | `packages/cli/src/commands/commands.ts` and the interface sources in github.com/anomalyco/opencode |
| Claude Code | `/model` switches and saves; aliases; `StopFailure` errors `rate_limit`, `billing_error` | code.claude.com/docs/en/model-config, /hooks |
| Antigravity | Record, resume, `/model` | [research/antigravity-cli.md](../research/antigravity-cli.md). The output of `agy models` and the words of its approval dialog are not documented: the reader is tolerant and the patterns are the general ones |

The stand-ins used by the tests (`server/test/fake-codex.js`, `fake-agent.js`) and the fixture `server/test/fixtures/chat/codex.jsonl` are synthetic, written from these sources.
