# Agent parity

What ghostdev can do with each agent CLI, and where that is decided in the code. Audit of 2026-12-29, written before anything was changed.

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
