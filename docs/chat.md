# Chat view

**Status: server and interface. Seen working in a browser against the synthetic transcript of the tests and a stand-in agent that reports hooks; not yet run with a real Claude Code session.** What the interface leaves out of [the design](design/chat-view.md) is listed [below](#interface).

The chat view shows what an agent did in a session as a list of steps (prompts, replies, reasoning, tool calls with their results, file edits, questions, permission requests) instead of the raw terminal. The server reads the agent's own record of the conversation; it stores no copy of it.

This works for **Claude Code**, **Codex** and **Antigravity CLI** (`agy`) sessions that ghostdev starts. Other agents have no adapter: see [Agents](#agents).

## Where the steps come from

Claude Code writes each session to a transcript, one JSON object per line, under `~/.claude/projects/<project>/<session id>.jsonl` (or under `CLAUDE_CONFIG_DIR`). Every hook event carries its path as `transcript_path`. ghostdev remembers the last one each session reported and reads that file.

Antigravity CLI writes each conversation to `<app data dir>/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl` (under `~/.gemini/antigravity-cli/`, or `ANTIGRAVITY_APP_DATA_DIR`), and ties the workspace directory to `<conversation id>` in `cache/last_conversations.json` (with `history.jsonl` and `cache/conversation_metadata.json` as fallbacks). Sessions whose agent is `antigravity` or whose command is `agy` resolve their transcript from the session's workspace directory without hooks.

- The file is read **incrementally**: each request reads only the bytes appended since the previous one. A line still being written (no newline yet) waits for the next read.
- At most the newest **5000 steps** per session are kept in memory, for at most 12 sessions; a session nobody asked about for 15 minutes is dropped and read again on the next request. Its cursors stay valid: the same file gives the same steps the same versions.
- After `/clear` or `--resume` Claude Code continues in another file. The session then shows the new conversation, and cursors of the old one are answered with `reset: true`.
- Subagents write their own transcripts (`<session id>/subagents/agent-*.jsonl`). They are not read: a subagent appears as the `Agent` tool call that started it, with its token and tool counts when it ends.

Claude Code's and Antigravity's transcript formats are internal and change between versions. What is read here was checked against Claude Code **2.1.358** and Antigravity CLI **1.6.5**. Lines of a kind that is not known are kept as `unknown` steps instead of being guessed at, and a broken line never stops the reading.

## Steps

Every step has:

| Field | Meaning |
|---|---|
| `id` | Stable within a transcript: the tool call id for `tool` and `question`, the line's `uuid` otherwise (`uuid.N` when a line holds several blocks, `L<offset>` for lines without one) |
| `type` | `user`, `assistant`, `thinking`, `tool`, `question`, `system` or `unknown` |
| `seq` | Position in the conversation, from 1. Sort by it |
| `rev` | The version of the session at which this step last changed |
| `turn` | Which turn it belongs to: a turn starts with each thing said to the agent |
| `at` | Epoch milliseconds, or `null` when the line has no timestamp |
| `sidechain` | `true` on steps a subagent wrote into the main transcript |
| `model`, `usage` | On steps written by the model. `usage` is on the first step of each API response only, so summing it over steps does not count a response twice |

Text in a step is cut to 2000 characters (600 for tool output, 1000 for reasoning); `chars` is the full length and `truncated` says whether it was cut. The [detail route](#one-step) returns the rest.

### `user`

```json
{
  "id": "00000000-0000-4000-8000-000000000002", "type": "user", "seq": 1, "rev": 1, "turn": 1, "at": 1767607202000,
  "kind": "prompt", "origin": "human",
  "text": "Add a greeting to app.js and run the tests", "chars": 42, "truncated": false
}
```

| `kind` | What it is |
|---|---|
| `prompt` | Typed by the user |
| `queued` | Sent while the agent was working, and picked up in the middle of the turn |
| `message` | From another agent |
| `notification` | A background task reporting back |
| `command`, `command-output` | A slash command and what it printed |
| `shell`, `shell-output` | A `!` command and its output |
| `compact-summary` | The summary that replaced the conversation after a compaction |
| `meta` | Context Claude Code added for the model (skill instructions, reminders). Not something anybody said; hide or collapse it |

`origin` is what Claude Code recorded (`human`, `peer`, `task-notification`) or `null`. `images` is the number of pasted images, when there are any.

### `assistant`

```json
{
  "id": "00000000-0000-4000-8000-000000000004", "type": "assistant", "seq": 3, "rev": 3, "turn": 1, "at": 1767607204000,
  "text": "I will read `app.js` first.", "chars": 27, "truncated": false, "model": "claude-test-1"
}
```

### `thinking`

```json
{
  "id": "00000000-0000-4000-8000-000000000003", "type": "thinking", "seq": 2, "rev": 2, "turn": 1, "at": 1767607203000,
  "text": "The user wants a greeting. I will read the file first.", "chars": 54, "truncated": false, "durationMs": 1200,
  "model": "claude-test-1",
  "usage": { "inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 2000, "cacheWriteTokens": 100 }
}
```

`text` is empty when the transcript holds the reasoning only in a form that cannot be read (this is common): show "thought for `durationMs`".

### `tool`

A tool call and its result, as one step. It appears with `status: "running"` and is updated (same `id` and `seq`, new `rev`) when the result is written.

```json
{
  "id": "toolu_edit1", "type": "tool", "seq": 5, "rev": 9, "turn": 1, "at": 1767607207700,
  "tool": "Edit", "title": "app.js",
  "input": { "replace_all": false, "file_path": "/home/user/repo/app.js", "old_string": "console.log(\"hi\")", "new_string": "console.log(\"hello\") console.log(\"world\")" },
  "status": "ok", "startedAt": 1767607207900, "endedAt": 1767607209400, "durationMs": 1500,
  "output": { "text": "The file /home/user/repo/app.js has been updated.", "chars": 49, "truncated": false },
  "file": { "path": "/home/user/repo/app.js", "rel": "app.js", "op": "edit", "added": 2, "removed": 1 },
  "permission": { "decision": "accept", "source": "user_temporary" },
  "model": "claude-test-1"
}
```

| Field | Meaning |
|---|---|
| `status` | `running` (no result yet), `ok`, `error` or `denied` (refused by the user or by a rule) |
| `title` | One line on what the call is about: the file, the command's description, the pattern |
| `input` | The top level of the input as one-line values of at most 200 characters; nested values are `"{…}"` or `"[N items]"` |
| `startedAt`, `endedAt`, `durationMs` | From the moment the tool started (after any wait for permission, when the transcript says) to its result. `null` while running |
| `output` | The start of the result's text; `images` when it holds images. `null` while running |
| `file` | Only for `Write`, `Edit`, `MultiEdit` and `NotebookEdit`: the absolute `path`, `rel` inside the session's folder (or `null`), `op` (`write`, `edit`, or `create` once known), and lines `added` and `removed` once the result is in |
| `permission` | How the call was let through or refused, when the transcript says: `decision` (`accept`, `reject`) and `source` (`config`, `user_temporary`, `user_permanent`, `user`) |
| `interrupted` | `true` when a shell command was interrupted |
| `agent` | For an `Agent` call that ended: `id`, `status`, `tokens`, `toolUses`, `durationMs` |

`tool` is `null` and `input` empty on a result whose call is older than the steps kept.

### `question`

`AskUserQuestion` (`kind: "question"`) and `ExitPlanMode` (`kind: "plan"`, with the plan in `plan` instead of `questions`).

```json
{
  "id": "toolu_ask1", "type": "question", "seq": 9, "rev": 18, "turn": 1, "at": 1767607218100,
  "kind": "question", "tool": "AskUserQuestion", "status": "answered", "answeredAt": 1767607219600,
  "questions": [{
    "question": "Which greeting should the app print?", "header": "Greeting", "multiSelect": false,
    "options": [{ "label": "Hello", "description": "Plain" }, { "label": "Howdy", "description": "Informal" }]
  }],
  "answers": [{ "question": "Which greeting should the app print?", "answer": "Hello" }]
}
```

`status` is `pending`, `answered` or `dismissed`.

### `system`

Something Claude Code noted that is neither side talking.

```json
{
  "id": "00000000-0000-4000-8000-000000000021", "type": "system", "seq": 13, "rev": 22, "turn": 2, "at": 1767607224600,
  "kind": "compact_boundary", "level": "info", "text": "Conversation compacted",
  "trigger": "manual", "preTokens": 5000, "postTokens": 800
}
```

| `kind` | Extra fields |
|---|---|
| `turn_duration` | `durationMs`: the turn that just ended |
| `compact_boundary` | `trigger`, `preTokens`, `postTokens` |
| `api-error` | `status` (the HTTP status), `level: "error"`; `text` is the message shown, such as a usage limit |
| `stop_hook_summary` | Only when a stop hook failed or kept the agent going |
| `away_summary`, `informational`, `local_command`, others | `text` |

### `unknown`

A line, or a block of a message, that could not be read. It keeps its place in the conversation.

```json
{ "id": "L29622", "type": "unknown", "seq": 23, "rev": 33, "turn": 4, "at": null, "reason": "unknown-type", "bytes": 106, "lineType": "brand-new-line-kind" }
```

| `reason` | |
|---|---|
| `unknown-type` | A line `type` not seen before (`lineType`) |
| `unknown-block` | A content block of a kind not seen before (`blockType`) |
| `unknown-content` | A message whose content is neither text nor blocks |
| `invalid-json`, `not-an-object` | Not a JSON object: a line cut short by a crash, for instance |
| `oversized` | A line longer than 32 MB, skipped without being loaded |
| `unreadable` | Anything else that went wrong reading the line |

### What is not a step

Lines that are Claude Code's own bookkeeping (request logs, file history, modes, queue operations) and the context it attaches for the model are read past. They are counted, as `bookkeeping` and `attachment`, in `transcript.lines` of the list response, next to the classes that do become steps; every line of the file is counted in exactly one class. Some of them feed the response instead: the session's title, cost and permission mode, and the time a tool call really started.

## Waiting for the user

`pending` in the list response is what the session is waiting for right now:

```json
[{ "kind": "permission", "tool": "Bash", "title": "Push", "at": 1798516589259, "stepId": "toolu_bash3", "subagent": false }]
```

- `permission`: a permission dialog is open. This comes from the `PermissionRequest` hook, which is the only place that says so: the transcript just shows a tool call without a result. `stepId` is the call it is about when it could be matched (by tool and by command, file, URL or pattern), else `null`. It goes away when the call gets a result, or when a hook shows the agent went on.
- `question` and `plan`: an `AskUserQuestion` or `ExitPlanMode` without an answer. Known from the transcript too, so it survives a server restart.

Pending permission requests are kept in memory only: after a server restart they are unknown until the next request. The session's `state` and `attention` ([claude-status.md](claude-status.md)) remain the reference for "this session needs you"; `pending` adds which call it is about.

Answering is not part of this API: type into the terminal (`POST /sessions/send`).

## API

### GET /chat/sessions?ws=ID

The sessions of a workspace that have a transcript, newest first: `[{ s, agent, adapter, available, size, updated, pending }]`. `available` is `false` when the file does not exist (a session that has not said anything yet, or a transcript Claude Code cleaned up).

### GET /chat/steps?s=SESSION

| Query | |
|---|---|
| (none) | The newest steps |
| `limit` | Steps per page: 100 by default, 500 at most |
| `before=SEQ` | The steps older than `SEQ`: a page of history. `cursor` is `null` in this answer |
| `after=CURSOR` | Only the steps that are new or changed since that cursor, oldest change first |
| `types` | Comma-separated step types to return |

```json
{
  "s": "gw-k3x9p2ma-1", "ws": "k3x9p2ma", "agent": "claude", "adapter": "claude",
  "cursor": "cf98d27cd8.34", "reset": false, "steps": [], "more": false, "total": 24, "first": 1,
  "pending": [],
  "usage": { "costUsd": 0.1234, "inputTokens": 365, "outputTokens": 305, "cacheReadTokens": 22000, "cacheWriteTokens": 1100, "responses": 11 },
  "meta": { "title": "Greeting in app.js", "model": "claude-test-1", "permissionMode": "default" },
  "transcript": { "size": 30487, "lines": { "bookkeeping": 10, "attachment": 1, "user": 6, "assistant": 14, "tool-result": 7, "system": 2, "unknown": 2 } }
}
```

How a client follows a session:

1. `GET /chat/steps?s=…` and keep `cursor`. `more: true` means older steps exist: ask for them with `before=` the lowest `seq` it has.
2. On a `chat` event for the session (or on a timer), `GET /chat/steps?s=…&after=<cursor>`. Merge the steps **by `id`** (a `tool` step comes back when its result arrives), keep the list sorted by `seq`, and keep the new `cursor`. While `more` is `true`, ask again.
3. If the answer has `reset: true`, the cursor was of another transcript (after `/clear`), or of an older server: drop everything and take the answer as a first page.

`total` is the number of steps so far and `first` the lowest `seq` still available (higher than 1 once more than 5000 were seen). `usage` counts each API response once, a subagent's included when it is in this transcript; `costUsd` is what Claude Code last wrote as the session's cost, or `null`. `pending`, `usage`, `meta` and `transcript` describe the whole session in every answer, whatever the page.

Errors: 400 `chat.session`, `chat.cursor`, `chat.before`; 404 `workspace.notFound`, `chat.noTranscript` (no hook of this session has named a transcript: not a Claude Code session, or not started by ghostdev), `chat.transcriptMissing` (named, but the file is not there or not where transcripts live).

### One step

`GET /chat/step?s=SESSION&id=ID[&max=N]` returns the step with a `detail` object, read again from the transcript:

```json
{
  "input": { "replace_all": false, "file_path": "/home/user/repo/app.js", "old_string": "console.log(\"hi\")", "new_string": "console.log(\"hello\")\nconsole.log(\"world\")" },
  "inputTruncated": false,
  "output": { "text": "The file /home/user/repo/app.js has been updated.", "chars": 49, "truncated": false },
  "diff": { "text": "@@ -1,1 +1,2 @@\n-console.log(\"hi\")\n+console.log(\"hello\")\n+console.log(\"world\")", "chars": 78, "truncated": false }
}
```

| Field | For |
|---|---|
| `input`, `inputTruncated` | `tool` and `question`: the whole input |
| `output` | A call with a result. Images are counted in `images`, never sent |
| `stderr` | A shell command that wrote to it |
| `diff` | An edit: the hunks Claude Code recorded |
| `text` | `user`, `assistant`, `thinking`, `system`: the whole text |
| `raw` | `unknown`: the line as it is in the file |

Each text is cut to `max` characters (65536 by default, 524288 at most). 404 `chat.stepNotFound` for a step that is not among those kept.

### Event `chat`

Sent on `GET /events` when a session has new or changed steps, or its `pending` changed:

```json
{ "s": "gw-k3x9p2ma-1", "ws": "k3x9p2ma", "cursor": "cf98d27cd8.34", "changed": 24, "pending": 1 }
```

At most one per session every 400 ms, however many steps arrived. For a session somebody asked for in the last 15 minutes, `cursor` is the current one and `changed` the number of steps new or changed since the previous event (all of them in the first). For the others the transcript is not parsed just to announce it: `cursor` is `null` and `changed` 0, meaning only "the file grew".

The trigger is the session's hook events for Claude Code (Claude Code writes the transcript a moment after the hook, so the server looks again three more times, over about 3 s, after the last change), and a 1 s file watch plus session state updates while an Antigravity session is open. The event carries no step: fetch them with `after`.

## Security

- **The client never names a file.** A request names a session; the path comes from what that session's hooks reported (Claude Code) or from the conversation mapped to that workspace's own folder (Antigravity), kept on the server. Hook requests are accepted from this machine only and carry the session's token.
- **Reads are confined** to the agent's transcript directory (`<Claude Code config dir>/projects` or `<Antigravity app data dir>/brain`). A path outside that directory, or not ending in `.jsonl`, is not remembered; before opening, links are resolved and the result must still be inside; the file is opened without following a link and must be a regular file. Paths mentioned inside transcript lines are never followed.
- **Step ids** are looked up in memory, never used to build a path.
- **Secrets**: every text that leaves the server (prompts, replies, tool inputs and outputs, diffs, raw lines) passes through the same redaction as the timeline (`server/modules/shared/redact.js`), in pieces for long texts, and values under a key that names a secret (`token`, `password`, `api_key`…) are replaced. It works by patterns and will miss some: see [SECURITY.md](SECURITY.md). Control and bidirectional characters are removed.
- **This shows more than the timeline.** The timeline deliberately keeps no file contents or command output; the chat view serves them, to whoever can reach the API. Like the terminal and the file panel, it relies on the access control in front of ghostdev.
- Images in a transcript are counted, not served. Lines over 32 MB are skipped.

## Agents

An adapter (`server/modules/chat/adapters.js`) says where an agent's record is, turns its lines into steps and reads a step's detail again. Adding an agent means writing one, plus a way to tie a ghostdev session to a record: Claude Code tells through its hooks; the others have none in ghostdev, so that link has to come from somewhere else (for instance, the newest record whose working directory is the workspace's and that started after the session did).

| Agent | Source | State |
|---|---|---|
| Claude Code | `<config dir>/projects/<project>/<session id>.jsonl`, named by `transcript_path` in hook events. Format internal and undocumented; checked against 2.1.358 | Adapter `claude` |
| Antigravity CLI (`antigravity`, or custom `agy`) | `<app data dir>/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl`, mapped from the workspace folder via `cache/last_conversations.json` (fallbacks: `history.jsonl`, `cache/conversation_metadata.json`). Checked against 1.6.5; see [antigravity-cli.md](research/antigravity-cli.md) | Adapter `antigravity` |
| Codex CLI | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`: the newest that began after the session did, in its folder. Read from Codex's source, which does not promise the format; not run against a real Codex. See [agent-parity.md](qa/agent-parity.md#sources) | Adapter `codex` |
| Gemini CLI | Its documentation says sessions are saved under `~/.gemini/tmp/<project_hash>/chats/`. The file format is not stated | unknown |
| opencode | Conversations are in a database behind its own server. Neither engine nor schema is documented | none |

Sessions of agents without an adapter answer 404 `chat.noTranscript`.

### What works and what does not for Antigravity

- **Works**: prompts (unwrapped from `<USER_REQUEST>` without the appended clock/settings metadata), `thinking` text, assistant replies, tool calls (`run_command`, `read_file`, `write_file`, `edit_file`, `invoke_subagent`, `update_steps`, `generate_image`, …) with their start/end timestamps, durations and outputs, backgrounded commands completed later by task `SYSTEM_MESSAGE` notifications, peer/subagent messages, `write_file`/`edit_file` line counts and diffs synthesized from `Content` or `Target`/`Replacement`, `ask_question` steps (including `pending` while unanswered), image counts on `media`, model name, conversation title (from `annotations/<id>.pbtxt` or `cache/conversation_metadata.json`), input/output/cache-read token counts, incremental reading and live `chat` SSE events while the chat is open.
- **Absent in Antigravity transcripts (left `null` or omitted, never invented)**: dollar cost (`usage.costUsd` is `null`; the header shows output tokens instead), `cacheWriteTokens`, `meta.permissionMode`, `thinking.durationMs`, separate `stderr` on shell commands (stdout and stderr share one output stream), `permission` decision/source fields, and subagent token/tool-count rollups (`step.agent`).
- **Live permission prompts**: Antigravity has no `PermissionRequest` hook and writes no transcript entry while waiting on a permission prompt, so `pending` carries `ask_question` waits only, not permission dialogs; a refused or canceled tool call shows as `denied` once `GENERIC` (`status: "CANCELED"`) is written. Keystrokes in `web/js/chat/keys.js` follow Claude Code's dialogs, so use **Open terminal** on a card to answer in `agy`'s TUI.

## Limits

- Claude Code sessions started by hand in a ghostdev terminal have no hooks, so no transcript is tied to them.
- Which transcript belongs to a session is learnt from hooks and kept in the server's state. A session whose transcript Claude Code deleted (its `cleanupPeriodDays`, 30 by default) answers `chat.transcriptMissing`.
- Steps older than the newest 5000 of a session cannot be listed or opened.
- Subagent transcripts are not read.
- A reply is written to the transcript block by block when each is complete: there is no token-by-token streaming here. The terminal has it.
- The final line of a file counts only once its newline is written.
- `durationMs` of a tool is taken from timestamps in the transcript, to the millisecond but including the time to write the line.
- `costUsd` is Claude Code's own figure, written from time to time, not at every step; with a subscription it is an estimate, not a charge.
- A change in Claude Code's transcript format shows up as `unknown` steps or missing fields, not as an error. `transcript.lines.unknown` in the list response is the number to watch.

## Interface

The chat is the other face of a session's tab: `Alt`+`C`, the **Chat** button over the terminal, the tab's menu or the command palette switch between the two. The terminal stays connected behind the chat, so going back is instant. The choice is remembered per session in the browser. Only agents with a chat adapter have a chat (Claude Code, custom agents with `detect: claude-hooks`, Antigravity CLI, and custom agents whose command is `agy`); for any other agent `Alt`+`C` says so and the terminal stays.

The code is `web/js/chat/` (styles in `web/css/chat.css`), loaded on its own like the other optional modules: without it the app works as before. Its rules (merging pages by cursor, turns, runs of steps, which requests can delete work, the markdown subset) have no DOM and are tested with `node --test` in `web/js/chat/test/`.

What it does:

- Turns with what you asked, what the agent said (a safe markdown subset built as DOM nodes: raw HTML stays text, only `http` and `https` links, no images loaded) and the steps in between. Three or more steps in a row fold into one line (`5 steps · 2 files · 2 failed`) once the turn is over.
- A step shows its state (running, done, failed, denied, waiting for you) as a mark and a word, its duration, and opens to its input, output and errors; long output is fetched in full on demand. A file edit shows `+a −r`, the diff of that step, and **Changes**, which opens the workspace's changes panel.
- What the agent is waiting for is docked above the message box: a permission request with the command, a question with its options, a plan. `1`, `2`, `3` answer it, except when the command can delete work (`rm -r`, `git push --force`, `git reset --hard`, `git clean -f`, `git branch -D`, `drop table`, `mkfs`, `dd of=`) or when the server could not tell which call the request is about.
- The message box sends with `Enter` (`Shift`+`Enter` for a new line, `↑`/`↓` for earlier prompts, the draft is kept per session). While the agent works the message is typed anyway, Claude Code keeps it for the next turn, and it is listed as sent until it shows up in the conversation. `Ctrl`+`Enter` interrupts the turn first; `Esc` twice, or **Stop**, interrupts.
- Usage in the header: the cost Claude Code last wrote, or output tokens, with the breakdown behind it.
- It follows the session through the `chat` event and the cursor, never reloading the list. Older steps load 100 at a time when you scroll up, what is on screen stays in place, and at most 1,500 steps are kept loaded (**Latest** goes back to the end). Turns out of view are not laid out.
- States: nothing yet, waiting for the agent to start, no record (a session ghostdev did not start), record deleted, cannot load (with retry; what was shown stays), entries from a version that is not understood.
- Keyboard: the steps are one tab stop walked with `↑`/`↓`, `←`/`→` close and open, `[`/`]` jump between turns, `Home`/`End`, `d` opens the changes, `c` copies the turn, `/` or any letter goes to the message box.

### How answers reach the agent

The server has no route to answer a request, so a card types into the agent's own dialog with `POST /sessions/send`: `1`/`2`/`3` for a permission dialog, the option's number for a question, `Escape` to skip, then text and `Enter` where a reason is given. The table is `web/js/chat/keys.js`. **It follows Claude Code's dialogs as documented and has not been tried against a real one**; every card has **Open terminal** for that reason, and a card that stays after an answer becomes usable again after a few seconds. A route that answers a request by its id would remove the guesswork.

### Left out of the design

| What | Why |
|---|---|
| Queue that can be edited and reordered | The server keeps no queue. Messages are typed into the agent, which queues them itself; they are shown as "sent, waiting" |
| Changing the permission mode, "Plan first" | No route sets them. The mode is shown, read-only |
| Stopping or redirecting a turn as its own request | No route. Both send `Escape` through `/sessions/send`; redirecting waits up to 5 s for the agent to be at its prompt and gives up with a message otherwise |
| Questions with several choices, or more than 8 options | Not answerable with single keys: the card says so and offers the terminal |
| Who sent an agent's message; a command's exit code | Not in the step. Shown as "From another agent" and "failed" |
| A subagent's own steps nested under its call | The list marks them `sidechain` but does not say which call they belong to. Shown indented in order |
| Find in conversation, pasting images or files into the message, `file:line` links, syntax colours in code blocks, a default face per agent, "open terminal beside", "restart agent" | Not done in this pass |
| Face kept with the layout on the server | Kept in the browser's storage, by session name |
| Totals of a turn whose start is on a page not loaded | Shown as a lower bound (`≥`) |
