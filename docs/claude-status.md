# Session state detection

| `state` in the API | Meaning |
|---|---|
| `busy` | The agent is working |
| `input` | At its prompt: a turn finished, or none has started |
| `perms` | Asking for permission, trust, or an answer to a question |
| `done` | The agent program finished (agents without hooks) |
| `error` | It stopped with an error |
| `shell` | No agent is running in the session |

The older `claude` field has `busy`, `input`, `perms` or `shell` (`done` and `error` appear as `input`). The duration of a state is kept in the server's memory and starts over when the server restarts.

## Who needs you

Being at the prompt is not the same as needing you, so each session also carries:

| Field | Meaning |
|---|---|
| `attention` | `needs-you`: it cannot go on without you (a permission request, a question, a trust dialog). `error`: it stopped with an error. `finished`: a turn ended or the agent program exited. `null`: working, never started or interrupted |
| `asked` | With `perms`: it is a question rather than a permission |
| `quietFinish` | A finish here is not news: a crew member or helper reports to another agent, a lead is waiting for them, or the session is open on a screen |

Notices follow the same split with their `level`: `attention` (needs you), `error`, and `info` for a finished turn (code `session.finished`), which only lands in the inbox. Claude Code's `Stop` payload does not say whether the last message asks for something, so a turn that ends with a question in plain text counts as finished; a question asked with `AskUserQuestion` or an elicitation counts as `needs-you`. For agents with neither hooks, a session log nor a known dialog on screen, silence cannot be told from a dialog, so they are reported as `finished` when their output stops.

`limit` is `null`, or `{ resetsAt, pct?, exhausted? }` when the turn ended because the account ran out. `handedOver` is true once another agent [took the work over](handoff.md).

## Sources

Each session says where its state came from in `source`:

- **`hooks`**: Claude Code sessions that ghostdev starts report their own events (prompt submitted, tool use, permission request, stop, failure, end). This does not depend on the look of the screen. If the screen clearly disagrees with an old hook state (a dialog that was answered, or nothing for 10 minutes), the screen wins.
- **`screen`**: Claude Code started by hand in a session. The rules below apply.
- **`log`**: Codex and Antigravity. The state is read from the record the agent keeps of its session: a turn that began, ended, failed or hit the limit of the account. An approval dialog is not in it, so the screen is read for that. When the record is silent while the screen moves, `activity` decides.
- **`activity`**: other agents. Busy while the terminal content changed in the last 4 seconds, otherwise waiting; `done` or `error` from the exit status. Idle and thinking cannot be told apart, except where the agent's definition has patterns for its screen (`screen` in `server/lib/agents.js`): a dialog on screen then gives `perms`.

## Screen rules

For a Claude Code session without hooks:

1. It looks for a pane running Claude Code: the pane's command is `claude`, or its process tree contains the `claude` binary or the Claude Code script run by `node` or `bun`. The active pane is checked first. If there is none, the state is `shell`. Where `/proc` cannot be read, a pane running `node` counts as Claude.
2. It reads the visible screen of that pane with `tmux capture-pane`.
3. It classifies the screen:
   - **The input box is there** (a `❯` or `!` line between two horizontal rules): `busy` if the footer says `esc to interrupt` or a spinner line is just above the box, otherwise `input`.
   - **No input box** (a dialog has replaced it): `perms` if it matches a permission, trust or question dialog; `busy` if it shows a spinner; `input` for other menus; otherwise `busy`.

The app receives changes over server-sent events and falls back to polling.

A notice that stops the CLI until a key is pressed ("enter to continue") is `perms` too, with its words in `notice: { text, id }`. No hook reports it, so the screen of a session whose hooks say `busy` is read every five seconds. Before the first turn, dialogs with "enter to confirm" or "esc to cancel" count as well. The rules are in `server/lib/blocking-notice.js`, and who answers is in [providers.md](providers.md#notices-that-stop-the-cli).

## Usage limits

Claude Code's status line also carries its usage limits, which is where ghostdev reads them. Qwen Code has a status line too, but its input has no plan or limit; the weekly limit is read from its `/usage` screen instead ([research/qwen-usage.md](research/qwen-usage.md#the-weekly-limit-of-the-plan)).

## Limits

- The screen patterns were checked against Claude Code **2.1.358**. A new release can change the interface and make screen-read states wrong.
- Screens that match nothing are reported as `busy`.

## Fixing a wrong state

Capture the screen while the dot is wrong:

```bash
tmux capture-pane -p -t <session>
```

The screen patterns are the `RE_PERMS`, `RE_BUSY`, `RE_READY`, `RE_RULE` and `RE_PROMPT` constants in `server/lib/detect.js`, used by `classifyPane()`; the hook rules are in `server/lib/hook-state.js`. Add a case to `server/test/api.test.js` (or `server/test/hook-state.test.js`) and run `npm test` in `server/`. In a bug report, include the capture (without private content) and `claude --version`.
