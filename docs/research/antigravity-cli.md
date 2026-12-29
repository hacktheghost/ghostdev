# Antigravity CLI: what it can do

Checked on 2026-12-28 with Antigravity CLI **1.6.5** (`agy`) on Linux, signed in with a Google AI Pro account. Antigravity CLI is Google's successor to Gemini CLI for personal accounts: Gemini CLI 0.74.1 refuses "Sign in with Google" with "This client is no longer supported for Gemini Code Assist for individuals… migrate to the Antigravity suite". See also [agent-clis.md](agent-clis.md).

Two kinds of statement are kept apart below: what was **run and seen** here, and what the model **said about itself** when asked (not verified one by one).

## Run and seen

| What | Result |
|---|---|
| Install | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` puts `~/.local/bin/agy` there and checks a SHA-512. No root needed |
| Sign-in | `agy` (or `agy login`) opens the Google sign-in. Credentials are kept under `~/.config/antigravity/` |
| Quota | `agy usage` prints four meters: Gemini models and "Claude and GPT models", each with a five-hour and a weekly limit and the reset time. No prompt is sent |
| Models | `agy models` listed 23: Gemini Neon, Carbon, Helium and Hydrogen at several effort levels, two "Orchestrator" models, and Claude Opus 5.5 and Sonnet 5.5 at three levels. Chosen with `--model`; `--effort` sets the reasoning effort |
| Headless run | `agy -p "<prompt>" --output-format json` returns `conversation_id`, `status`, `response`, `duration_seconds`, `num_turns`, `usage` (input, output, thinking, cached tokens) and `denied_actions`. `stream-json` and `--json-schema` (structured output) are offered too |
| A real task | A read-only review of two files took 158 s and 75,909 tokens, and moved the five-hour Gemini meter from 100% to 98%. Its four findings were all confirmed in the code |
| Permissions | Modes `accept-edits`, `auto`, `plan` (`--mode`), and `--dangerously-skip-permissions`. In headless mode a tool that needs the "command" permission is denied without asking and the run ends with an empty response; `denied_actions` names it. Allow rules go in `permissions.allow` of `settings.json` |
| Trusted folders | Opening a directory for the first time asks `"Do you trust the contents of this project?"` and appends accepted paths to `"trustedWorkspaces"` in `~/.gemini/antigravity-cli/settings.json`. Passing `--settings '{"trustedWorkspaces":["<dir>"]}'` trusts `<dir>` for that session only without writing `settings.json` |
| In a ghostdev crew | Started as a custom agent (`agy`, prompt through `--prompt-interactive`, resume with `--continue`), it read the brief, ran shell commands in its worktree in `auto` mode and showed its steps. ghostdev sees it through screen activity only: no hooks, no chat view, no usage meter |
| Image generation | Three 1024×1024 PNG icons from a brief and the existing brand mark, in 191 s, with `--sandbox --dangerously-skip-permissions` in a throwaway directory. The drafts are in `docs/design/icon-drafts/` |
| Sandbox | `--sandbox` runs with terminal restrictions. By the model's own account the default sandbox has no network and limits reads and writes to the workspace, scratch directories and `/tmp` |

### Subcommands (`agy --help`)

```
Available subcommands:
  acp             Start the Agent Client Protocol (ACP) stdio server
  agent           List available agents
  agents          List available agents
  agentview       Open the CLI on the Agent View: every conversation, what waits on you
  changelog       Show changelog and release notes
  conversations   Manage saved conversations (list, clean, compact)
  help            Show help for subcommands
  install         Configure environment paths and shell settings
  login           Sign in to your account
  logout          Sign out and clear saved credentials
  mcp             Manage MCP servers (add, remove, list, enable, disable)
  mic-serve       Serve this machine's microphone to a CLI on another host
  models          List available models
  plugin          Manage plugins (install, uninstall, list, enable, disable)
  plugins         Alias for plugin
  remote-control  Connect this machine to web/mobile Remote Control (start, status, stop)
  server          Manage the shared local CLI server (start, status, stop, restart, run)
  update          Update CLI
  usage           Show account quota usage
```

### Options (`agy --help`)

```
Usage of agy:
  --add-dir                       Add a directory to the workspace (repeatable) (default [])
  --agent                         Agent for the current CLI session
  -c                              Short alias for --continue
  --continue                      Continue the most recent conversation
  --conversation                  Resume a previous conversation by ID
  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting
  --disable-slash-commands        Disable slash command and skill expansion in print mode
  --effort                        Reasoning effort for the current CLI session (none|low|medium|high|xhigh|max)
  --hub                           Serve the Web UI on a local port instead of the terminal UI
  --hub-port                      Port for the web UI in --hub mode; 0 uses 4400 (default 0)
  -i                              Short alias for --prompt-interactive
  --input-format                  Input format for print mode (text, stream-json). stream-json reads one NDJSON message per line from stdin and runs a turn for each; it requires --output-format stream-json (default text)
  --json-schema                   Optional JSON schema string or path to a schema file to enforce structured output (for stream-json, only applicable to the final result)
  --log-file                      Override CLI log file path
  --mode                          Set the agent execution mode for this session (accept-edits, auto, plan)
  --model                         Model for the current CLI session
  --new-project                   Create a new project for this session
  --no-server                     Run with an embedded language server instead of attaching to or starting a shared server
  --output-format                 Output format for print mode (text, json, stream-json) (default text)
  -p                              Short alias for --print
  --print                         Run a single prompt non-interactively and print the response
  --print-timeout                 Optional time limit for print mode; 0 waits until the turn completes (default 0s)
  --project                       Project ID or project name for the current CLI session
  --prompt                        Alias for --print
  --prompt-interactive            Run an initial prompt interactively and continue the session
  -r                              Short alias for --conversation
  --remote-agent                  Run this session's conversations using remote agents; --project then names a remote project by ID or name, otherwise they open in this machine's default remote project
  --remote-control                Create a remote connection for the CLI session on start up
  --resume                        Alias for --conversation
  --sandbox                       Run in a sandbox with terminal restrictions enabled
  --server                        Attach to a running shared CLI server (fail if none is running)
  --settings                      Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path
```

### Folder trust (`agy` and `gemini`, verified in a temporary `HOME`)

Checked on 2026-12-29 in isolated temporary `HOME` directories without sending prompts or touching user settings:

- **Antigravity CLI 1.6.5 (`agy`)**:
  - **Where trust is stored**: `~/.gemini/antigravity-cli/settings.json`, as a JSON string array under `"trustedWorkspaces"`. Answering `Yes, I trust this folder` to `"Accessing workspace: <path> / Do you trust the contents of this project?"` appends `<path>` to `"trustedWorkspaces"` and keeps existing entries and other keys intact.
  - **Flags and environment variables**: `agy` has no `--skip-trust` flag and no workspace-trust environment variable in its binary or `--help`, but `--settings '{"trustedWorkspaces":["<path>"]}'` (`--settings` is documented in `agy --help` as *"Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path"*) skips the trust dialog for `<path>` in that session.
  - **Session isolation**: verified across four concurrent sessions sharing one `agy server` daemon and across an in-session `/theme` change. Each session evaluates its own `--settings` override without granting trust to untrusted sibling sessions or revoking `"trustedWorkspaces"` entries from `settings.json` in sessions started without `--settings`, and saving another setting in `/theme` writes only that setting to `settings.json` while leaving `"trustedWorkspaces"` on disk untouched.
- **Gemini CLI 0.74.1 (`gemini`)**:
  - **Where trust is stored**: `~/.gemini/trustedFolders.json` (overridable via `GEMINI_CLI_TRUSTED_FOLDERS_PATH`), as a JSON object mapping real paths to `"TRUST_FOLDER"`, `"TRUST_PARENT"` or `"DO_NOT_TRUST"`. Although the bundled `trusted-folders.md` still says folder trust is off by default, `isFolderTrustEnabled` in `trustedFolders.ts` defaults `security.folderTrust.enabled` to `true`, so new directories stop at `"Do you trust the files in this folder?"`.
  - **Flags and environment variables**: both `--skip-trust` (*"Trust the current workspace for this session"*) and `GEMINI_CLI_TRUST_WORKSPACE=true` are documented in `gemini --help` and `docs/cli/trusted-folders.md`; `--skip-trust` sets `GEMINI_CLI_TRUST_WORKSPACE=true` inside the `gemini` process only (so it does not leak into an interactive wrapper shell after `gemini` exits) and leaves `~/.gemini/trustedFolders.json` untouched.

## Conversations and transcripts on disk (run and seen)

Checked across 25 saved conversations on this machine and five small probe runs (`342b19cd-c70f-4485-9a43-7aa7be528392`) in a throwaway folder (`/tmp/gd-agy-throwaway`, removed afterwards).

### Where conversations live

- `~/.config/antigravity/` holds `credential-user-scope` only. `~/.antigravity` does not exist, and `~/.local/share/` has no Antigravity directory.
- Every conversation and CLI state file lives under `~/.gemini/antigravity-cli/` (overridable through `ANTIGRAVITY_APP_DATA_DIR`):
  - `conversations/<id>.db` (with `-wal` and `-shm`): per-conversation SQLite database holding the internal binary trajectory.
  - `conversation_summaries.db`: SQLite index and FTS5 table over all conversations (`workspace_uris`, `title`, `step_count`, `status`, `parent_conversation_id`).
  - `brain/<id>/.system_generated/logs/transcript.jsonl` and `transcript_full.jsonl`: plain UTF-8 NDJSON logs of the conversation, with 100 KB chunks under `chunks/transcript/` and `chunks/transcript_full/`, and truncated command outputs saved in `brain/<id>/.system_generated/steps/<step_index>/output.txt`.
  - `annotations/<id>.pbtxt`: text protobuf carrying `title:"…"` and `last_user_view_time` once a conversation has an auto-generated or user-edited title.
- `agy conversations` offers `list` (`--limit`, `--sort size|age`, human-readable table only, no JSON output), `clean` and `compact`.
- `transcript.jsonl` shortens long `content` strings (`"truncated_fields": ["content"]`) and stringifies some tool argument values. `transcript_full.jsonl` has the exact same line count and order, keeps full `content` and structured JSON `args`, and adds `response_id` on model turns.
- **Live appending**: verified both during an active interactive session and across headless `--continue` runs. Each step is appended as one newline-terminated JSON object to `transcript_full.jsonl` as soon as the step completes (or moves to background `RUNNING`), and earlier lines are never rewritten in place.

### How a conversation is tied to a working directory

Transcript lines carry no `cwd` field; Antigravity ties working directories to conversation UUIDs in three plain files under `~/.gemini/antigravity-cli/`:

1. `cache/last_conversations.json`: `{ "<abs-cwd>": "<conversation-id>" }`, updated immediately whenever a conversation starts or continues in that directory (both interactive sessions and `-p` headless runs).
2. `history.jsonl`: `{ "display", "timestamp", "workspace", "conversationId" }`, appended when prompts are typed interactively in the TUI.
3. `cache/conversation_metadata.json`: `{ "conversations": { "<id>": { "summary": { "ID", "Title", "WorkspaceURIs": ["file:///…"], … }, "is_internal": false, "last_modified_time": "…" } } }`, cached when conversation summaries are loaded; subagent conversations are marked `"is_internal": true`.

### Transcript line format (`transcript_full.jsonl`)

Every line is a JSON object with `step_index` (`0, 1, 2, …`, strictly increasing), `source` (`"USER_EXPLICIT"`, `"MODEL"`, `"SYSTEM"`), `type`, `status` (`"DONE"`, `"RUNNING"`, `"ERROR"`, `"CANCELED"`) and `created_at` (RFC 3339 UTC):

- **`USER_INPUT`**: a user turn (`source: "USER_EXPLICIT"`). `content` wraps what was typed in `<USER_REQUEST>\n…\n</USER_REQUEST>`, followed by `<ADDITIONAL_METADATA>…</ADDITIONAL_METADATA>` and optional `<USER_SETTINGS_CHANGE>…</USER_SETTINGS_CHANGE>`.
- **`PLANNER_RESPONSE`**: one model response (`source: "MODEL"`), with `model`, `response_id`, `input_tokens`, `output_tokens` and `cache_read_tokens` (no dollar cost and no `cache_write_tokens`). Carries any combination of `thinking` (plain text reasoning, without a thinking duration), `content` (assistant markdown reply) and `tool_calls: [{ "name", "args" }]`. Tool calls have no UUID of their own: `K` calls on step `N` are followed in order by `K` `GENERIC` lines at `step_index` `N + 1 … N + K` (verified with zero mismatches across all 25 transcripts on disk).
- **`GENERIC`**: a tool execution result (`source: "MODEL"`). `content` begins with `Created At: <RFC3339>\nCompleted At: <RFC3339>\n` followed by the tool's output.
  - Commands (`run_command`, `args: { CommandLine, toolSummary, WaitMsBeforeAsync }`) set integer `exit_code`. When a command exits non-zero, `status` is still `"DONE"` while `exit_code` is non-zero. Commands exceeding `WaitMsBeforeAsync` write `status: "RUNNING"` (`Tool is running as a background task with task id: <id>/task-<step_index>`) and report completion later in a `SYSTEM_MESSAGE`.
  - Tool execution failures (such as a missing file or unmatched `edit_file` target) set `status: "ERROR"` and `error: "<reason>"`.
  - Refused or canceled calls set `status: "CANCELED"` (`Step was canceled`).
  - Image tools attach `media: [{ "mime_type", "uri" }]`.
- **File writes and edits**: `write_file` carries `{ Path, Content, Overwrite, Append }` and writes `Created file.` (or `Updated file.` / `Appended to file.`). `edit_file` carries `{ Path, Target, Replacement }` or `{ Path, Edits: [{ Target, Replacement }] }` and writes `Made N replacement(s) in <path> starting at line L (+A/-R lines).` Structured patch hunks are not stored separately, so a diff view has to be built from `Target`/`Replacement` (or `Content` on new files).
- **Questions (`ask_question`)**: recorded as a `tool_calls` entry `{ "name": "ask_question", "args": { "questions": [{ "question", "options": ["…"], "is_multi_select" }] } }`. Its `GENERIC` line holds `A1: <answer>` (empty `A1: ` when unanswered in headless mode).
- **`SYSTEM_MESSAGE`**: `source: "SYSTEM"`, wrapping `<SYSTEM_MESSAGE>\n[Message] timestamp=… sender=<sender> priority=… content=…\n</SYSTEM_MESSAGE>`. `sender` is `<id>/task-<step_index>` when a background task finishes, another conversation UUID when a subagent or peer sends a message, or `system` for runtime notices.

### Other output and hook channels checked

- **`--output-format stream-json`**: available in `-p` / `--print` mode only (not interactive sessions). Emits `init` (`conversation_id`, `model`, `cwd`, `tools`, `permission_mode`), `step_update` (`ACTIVE`/`DONE` events per step with `usage` and `duration_seconds`, but omitting `thinking` text and `write_file`/`edit_file` bodies) and `result`.
- **Lifecycle hooks (`.agents/hooks.json`)**: documented in the bundled `agy-customizations` skill (`docs/hooks.md`). Supports synchronous command hooks on `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation` and `Stop` (with `conversationId`, `transcriptPath` and `cwd` on stdin), but has no `PermissionRequest` event and no per-session `--settings` hook flag (hooks are discovered from `.agents/hooks.json` in the workspace or `~/.gemini/config/`).

## What the model says it has

Asked in a headless session to list only what it had available, without calling anything. This is its answer, unedited. Not verified item by item; web search was not exercised by this check.

```
TOOLS
- read_file: reads text, image, document, spreadsheet, audio, and video files with range or window options.
- write_file: creates, overwrites, or appends text files and markdown artifacts.
- edit_file: replaces exact target strings in existing files in single or batched edits.
- run_command: executes bash commands in the workspace (sandboxed by default, with optional backgrounding, daemon mode, or sandbox bypass).
- manage_task: lists, checks status/logs, sends input to, or kills background tasks.
- update_steps: shows and updates a live step checklist for the user.
- ask_question: asks the user one or more multiple-choice questions and waits for answers.
- search_web: performs web searches and returns summaries with URL citations (optional domain focus).
- define_subagent: defines a new reusable subagent type for this conversation.
- invoke_subagent: launches a subagent in the background with configurable model and workspace mode.
- manage_subagents: lists or terminates active direct subagents.
- send_message: sends a message to another agent (parent, subagent, or peer).
- schedule: creates a one-shot timer or recurring cron job that notifies this agent.
- run_workflow: runs a Python workflow script to orchestrate parallel or staged agents and tool calls.
- swarm: manages a multi-agent swarm on a shared message board (restricted to active /swarm sessions or explicit user/skill request).

SUBAGENTS
- self: inherits this agent's full tools, prompt, and model in a separate conversation context; returns messages and workspace changes.
- research: read-only, no-network codebase/file research subagent; returns findings and analysis.
- image-generator: generates or edits images from a brief (powered by Nano Banana); returns saved image file paths.
- custom subagents: new subagent types can be created dynamically via define_subagent with optional write, MCP, or subagent tools.

SLASH COMMANDS
- /goal: runs a long-running task thoroughly until fully achieved.
- /compact: compacts or summarizes conversation context to free context space.
- /schedule: sets a recurring schedule or one-shot timer for an instruction.
- /browser: assists with web browsing, web search, or web app interaction.
- /plan: runs step-by-step planning before execution on complex tasks.
- /grill-me: aligns on a plan via an interactive interview to resolve design decisions.
- /teamwork: coordinates a team of autonomous agents on a large project.
- /learn: persists corrected behavior or complex setup knowledge for future tasks.
- /boost: applies deep thinking, planning, multiple perspectives, and rigorous verification.
- /swarm: referenced by the swarm tool for starting a multi-agent swarm session (exact CLI command availability beyond that reference is unknown).
- other built-in CLI slash commands: unknown.

SKILLS/PLUGINS
- agy-customizations: available built-in skill covering Antigravity skills, rules, plugins, hooks, and MCP servers (not loaded into context yet).
- antigravity-guide: available built-in skill for Google Antigravity features, models, plans, billing, CLI, IDE, and SDK docs (not loaded into context yet).
- conversations: available built-in skill for managing local Antigravity conversations over HTTP+JSON (not loaded into context yet).
- run-workflow: available built-in skill documenting Python workflow orchestration with run_workflow (not loaded into context yet).
- swarm_monitor: available built-in skill for a native-swarm monitor worker (not loaded into context yet).
- swarm_pane: available built-in skill for a /swarm coordinator updating the Swarm UI overview (not loaded into context yet).
- plugins and MCP servers: none exposed as callable tools in this session (whether any are installed externally is unknown).

INPUT TYPES
- text: plain-text and source files via read_file (line range and byte offset).
- images: png, jpeg, webp, heic, heif via read_file (low, medium, or high resolution).
- documents: pdf, docx, doc, pptx, ppt, odt, odp via read_file (page_image and/or page_text).
- spreadsheets: xlsx, xls, ods via read_file (data, formulas, and/or visual images).
- audio: mp3, wav, m4a, aac, ogg, opus, flac via read_file (millisecond time windows).
- video: mp4, webm via read_file (sampled frames, audio track, and/or timestamped transcript).

OUTPUT TYPES
- files: text, code, and markdown artifacts via write_file and edit_file (or any file format generated via local commands in run_command, though installed local binaries are unknown).
- images: created or edited via the image-generator subagent (saved as image files).
- audio: no dedicated built-in audio generation tool (only possible via local CLI tools in run_command if installed; availability unknown).
- video: no dedicated built-in video generation tool (only possible via local CLI tools in run_command if installed; availability unknown).

WEB
- search: search_web tool is available and returns summarized results with URL citations.
- fetch: no dedicated URL fetch tool; run_command has no network access in standard sandbox mode (network requires BypassSandbox with user approval).
- browser control: no browser automation or control tools are available in this session.

HOOKS
- CLI hook lifecycle and event types: unknown without reading the agy-customizations skill (the skill description confirms hooks exist in Antigravity, not which ones are active here).
- external HTTP/event subscriptions: unknown without reading the conversations skill (which mentions HTTP+JSON conversation management).
- on-disk session logs: conversation transcripts are written to transcript.jsonl and transcript_full.jsonl in the conversation logs directory.
- internal agent wakeups (not outer hooks): this session receives notifications from subagents, background tasks, schedule timers/crons, and queued user messages.

LIMITS
- read_file max file size: 100 MB.
- read_file text window: max 800 lines or 46,080 bytes per call.
- read_file documents: default 10 pages, max 100 pages per call.
- read_file spreadsheets: default 2,000 cells, max 20,000 cells per call.
- read_file audio: default 300,000 ms (5 min), max 1,800,000 ms (30 min) per call.
- read_file video: default 60 frames, max 600 frames per call; FPS must be in (0, 24].
- run_command sync wait: WaitMsBeforeAsync 500 to 10,000 ms before backgrounding; standard sandbox blocks network and restricts writes/reads outside workspace, artifact/scratch dirs, system binaries, and /tmp.
- run_workflow sync wait: WaitMsBeforeAsync 0 to 10,000 ms.
- update_steps checklist: max 12 steps (recommended 3 to 12).
- swarm worker names: max 24 chars (including -<k> suffix), lowercase alphanumeric plus - and _, starting with letter/digit, excluding all, coordinator, and coordinator-*.
- context window size, output token cap, command stdout truncation, rate limits, and max concurrent subagents/tasks: unknown.
```

## What this means for ghostdev

These are proposals, not built.

1. **A second quota.** Reviews and research can run on the Google plan instead of the Claude one. The first crew member on Antigravity is an independent reviewer; a different model reading the code is the point.
2. **Images.** The `image-generator` subagent can make icons and illustrations. In headless mode it needs the command permission, so it must run with an allow rule or with `--dangerously-skip-permissions` inside a throwaway directory.
3. **State and chat view for Antigravity sessions.** `transcript_full.jsonl` under `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/` is appended live for both interactive and headless runs, and `cache/last_conversations.json` maps the workspace directory to `<id>`, so `server/modules/chat/antigravity.js` can serve the chat view without a wrapper or workspace files. Permission prompts are not written before a decision (no `PermissionRequest` hook exists), so live permission cards remain Claude-only.
4. **Usage meter.** `agy usage` is tab-separated and cheap: the top bar could show it next to Claude Code's.
5. **Trusted folders.** ghostdev should answer or pre-approve the trust question for a worktree it created itself, or the first session of every workspace stops there.
6. **Reads more than text.** By its account it reads PDF, office documents, spreadsheets, audio and video. Useful for tasks that start from a recording or a document.
7. **No audio output** and no browser control in the CLI session, by its account.

## Not verified

- Every line under "What the model says it has", including file-size limits and the list of slash commands.
- Web search, subagents, workflows, swarm, schedules, MCP servers, plugins, `--hub`, `remote-control`, `mic-serve`, `agentview` and `acp`.
- What the Google AI Pro plan grants in numbers: the meters show percentages only.
- Whether the Claude models listed can be used on this plan (their meter read 100%; none was called).
- Windows: nothing here ran on Windows.
