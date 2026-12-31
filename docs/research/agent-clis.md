# Command-line coding agents: verified catalogue

Research date: 2026-12-28. Every fact below comes from the tool's own documentation or repository, fetched and read on that date, or from `claude --help` of the Claude Code 2.1.358 installed on this machine. No agent was installed or run for this document, so nothing here was observed in a terminal except the Claude Code help text. A value with no source is written **unknown**.

**Question:** which command-line agents can ghostdev add as built-ins (gap 5 of [competitive-matrix.md](competitive-matrix.md)), what does each need on native Windows, and are today's four entries in `server/lib/agents.js` still right?

## Short answer

- **Today's built-ins:** Claude Code, Codex and Gemini CLI match their documentation. **opencode needs a check:** in its repository the root command has `--prompt`, `--continue` and `--auto` but no `--model`, and its package and repository were renamed. Confidence: high for the first three, medium for opencode (read from the development branch, not from a release).
- **Complete enough to add now (5):** GitHub Copilot CLI, Qwen Code, Kiro CLI, Pi and Antigravity CLI. Each has a sourced command, first prompt, resume, model flag and permission flags.
- **Partly documented (5):** Grok Build, Kimi Code and Droid lack one field each; Goose and Aider do not fit the current schema; details below.
- **Not proposed (2):** Amp (resume, model and permissions not documented in the pages read) and Cursor CLI, whose documentation now redirects to Grok Build.
- **Native Windows, stated by the vendor:** Claude Code, Codex, Gemini CLI, opencode, Grok Build, Copilot CLI, Goose, Kiro CLI, Droid, Kimi Code (needs Git for Windows), Pi and Antigravity CLI. **Amp says "Windows through WSL".** Aider and Qwen Code publish a PowerShell installer but no support statement was found.

## Summary

"Hooks" means the agent can call a command on lifecycle events, which is what ghostdev uses for Claude Code's state. "Stream" means a machine-readable event stream exists, in every case only for non-interactive runs.

| Agent | Command | First prompt (interactive) | Resume latest | Model | No-questions flag | Native Windows | State signals | Usage or limits |
|---|---|---|---|---|---|---|---|---|
| Claude Code | `claude` | positional | `--continue` | `--model` | `--dangerously-skip-permissions` | yes | hooks, transcript path, stream | yes (status line JSON) |
| Codex | `codex` | positional | `resume --last` | `--model` | `--dangerously-bypass-approvals-and-sandbox` | yes | hooks, transcript path, stream | yes (`/status`, `/usage`, status line) |
| Gemini CLI | `gemini` | `-i` | `--resume latest` | `--model` | `--approval-mode yolo` | yes (Windows 11 24H2+) | hooks, session files, stream | unknown |
| opencode | `opencode` | `--prompt` | `--continue` | not on the root command | `--auto` (not explicitly denied) | yes | database, local server, stream | unknown |
| Grok Build | `grok` | unknown | `--continue` | `--model` | `--always-approve` | yes (PowerShell) | hooks, stream | `/usage` (credits) |
| Copilot CLI | `copilot` | `-i` | `--continue` | `--model` | `--allow-all` | yes | hooks, stream, logs | unknown |
| Amp | `amp` | standard input | unknown | unknown | unknown | no (WSL) | unknown | unknown |
| Aider | `aider` | unknown | `--restore-chat-history` (history only) | `--model` | `--yes-always` | unknown | history file, notification command | unknown |
| Goose | `goose` | `run -t … -s` | `session --resume` | `--model` (on `run`) | default mode is autonomous | yes | stream | unknown |
| Qwen Code | `qwen` | `-i` | `--continue` | `--model` | `--approval-mode yolo` | installer only | hooks, session files, stream | unknown |
| Kiro CLI | `kiro-cli` | positional (`chat`) | `chat --resume` | `--model` | `--trust-all-tools` | yes | hooks, stream, log file | unknown |
| Droid | `droid` | positional | `--resume` | `--model` | `--skip-permissions-unsafe` (shown for `exec`) | yes | hooks | unknown |
| Kimi Code | `kimi` | unknown | `--continue` | `--model` | `--auto` | yes, with Git for Windows | hooks, stream, local web service | unknown |
| Pi | `pi` | positional | `--continue` | `--model` | never asks | yes | stream, RPC mode | unknown |
| Antigravity CLI | `agy` | `-i` | `--continue` | `--model` | `--dangerously-skip-permissions` | yes | stream | `/usage`, `/credits` pages exist, not read |
| Cursor CLI | see Grok Build | | | | | | | |

## Today's built-ins against the documentation

| Entry in `server/lib/agents.js` | Result | Evidence |
|---|---|---|
| `claude`: positional prompt, `--continue`, `--model`, `--permission-mode manual` / `auto`, `--dangerously-skip-permissions` | **verified** | `claude --help` lists `manual` and `auto` among the choices; the docs say `manual` is an alias of `default` [CC-PERM], [CC-CLI] |
| `codex`: positional prompt, `resume --last`, `--model`, `--sandbox read-only` or `workspace-write` with `--ask-for-approval on-request`, `--dangerously-bypass-approvals-and-sandbox` | **verified** | [CX-REF]. Note: the reference lists only `on-request` and `never` for `--ask-for-approval`, and a newer `--approve-for-me` flag (automatic review with the workspace-write sandbox) that could serve as `auto` |
| `gemini`: `--prompt-interactive`, `--resume latest`, `--model`, `--approval-mode default` / `auto_edit` / `yolo` | **verified** | [GM-REF] |
| `opencode`: `--prompt`, `--continue`, `--auto` | **verified in source** | [OC-SRC] |
| `opencode`: `modelArg: 'flag:--model'` | **not verified, probably wrong for current versions** | In [OC-SRC] `--model` is defined for `opencode run` and `opencode mini` only; the root command takes a directory, `--continue`, `--session`, `--prompt` and the permission flags. The docs show `--model` only with `run` and `mini` [OC-CMD]. Read from the `dev` branch; an installed release may differ. Check with `opencode --help` |
| `opencode`: install name | **changed** | The npm package is now `@opencode/cli` and the repository `anomalyco/opencode` [OC-INTRO] |

## Agent sheets

Each sheet gives: install, first prompt, resume, model, permissions, Windows, state signals, version and update.

### Claude Code

- **Install:** native installer `curl -fsSL https://claude.ai/install.sh | bash` (macOS, Linux, WSL); PowerShell `irm https://claude.ai/install.ps1 | iex`; `winget install Anthropic.ClaudeCode`; `brew install --cask claude-code` [CC-SETUP].
- **First prompt:** positional argument; **resume:** `-c`/`--continue` (most recent in the directory), `-r`/`--resume [id]`; **model:** `--model` (help text).
- **Permissions:** `--permission-mode` with `default` (alias `manual`), `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`; `--dangerously-skip-permissions` equals `bypassPermissions` [CC-CLI], [CC-PERM].
- **Windows:** native on Windows 10 1809+ or Server 2019+. Git for Windows is recommended so the Bash tool works; without it Claude Code uses PowerShell as its shell tool [CC-SETUP].
- **State:** hooks including `PermissionRequest`, `Notification`, `Stop`, `SessionStart`, `PreToolUse`; hook input carries `transcript_path` [CC-HOOKS]. Non-interactive `--output-format stream-json` (help text).
- **Usage:** the status line receives `rate_limits.five_hour` and `rate_limits.seven_day` with percentage and reset time [CC-STATUS].
- **Version and update:** `claude --version`; `claude update`. Native installs update themselves in the background; WinGet and Homebrew installs do not [CC-SETUP].

### Codex CLI

- **Install:** `curl -fsSL https://chatgpt.com/codex/install.sh | sh`; Windows `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`; `npm install -g @openai/codex`; `brew install --cask codex` [CX-README], [CX-CLI].
- **First prompt:** optional positional prompt; **resume:** `codex resume --last` (scoped to the working directory unless `--all`); **model:** `--model`/`-m` [CX-REF].
- **Permissions:** `--sandbox read-only | workspace-write | danger-full-access`; `--ask-for-approval on-request | never`; `--approve-for-me` (automatic approval review); `--dangerously-bypass-approvals-and-sandbox` (alias `--yolo`) [CX-REF].
- **Windows:** native in PowerShell with a Windows sandbox, "instead of requiring WSL or a virtual machine"; three sandbox implementations (`mxc`, `elevated`, `unelevated`), of which `elevated` needs an administrator-approved setup [CX-WIN].
- **State:** hooks (`SessionStart`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop`, `UserPromptSubmit` and others) in `hooks.json` or `[hooks]` of `config.toml`; user file `~/.codex/hooks.json`, on Windows `%USERPROFILE%\.codex\hooks.json`; hook input carries `session_id` and `transcript_path`; hooks must be trusted before they run [CX-HOOKS]. `codex exec --json` prints one JSON event per line [CX-REF].
- **Usage:** `/status` (token usage, context), `/usage` (account usage), and a configurable status line with limits [CX-REF].
- **Version and update:** `codex update`; `npm install -g @openai/codex`; `brew upgrade --cask codex` [CX-REF], [CX-CLI]. The version flag was not found in the pages read.

### Gemini CLI

- **Install:** `npm install -g @google/gemini-cli`; `brew install gemini-cli`; `npx @google/gemini-cli` [GM-README].
- **First prompt:** `-i`/`--prompt-interactive`; a positional query also "defaults to interactive mode in a TTY"; **resume:** `-r`/`--resume latest` or an index; **model:** `-m`/`--model` [GM-REF].
- **Permissions:** `--approval-mode default | auto_edit | yolo | plan`; `--yolo` is deprecated [GM-REF].
- **Windows:** requirements list Windows 11 24H2+, macOS 15+ and Node.js 20+ [GM-INSTALL].
- **State:** hooks in `settings.json` (`SessionStart`, `BeforeTool`, `AfterAgent`, `Notification` and others) [GM-HOOKS]; sessions stored in `~/.gemini/tmp/<project_hash>/chats/` [GM-SESSION]; `-o stream-json` [GM-REF].
- **Version and update:** `gemini --version`; reinstall with npm (`@latest`, `@preview`) [GM-REF], [GM-README]. An update command was not found.
- **Note:** Antigravity's documentation has a page on migrating from Gemini CLI to Antigravity CLI [AG-MIG]. Whether Gemini CLI is being retired was not stated in the pages read.

### opencode

- **Install:** `curl -fsSL https://opencode.ai/v2/install | bash`; `npm install -g @opencode/cli`; `brew install anomalyco/tap/opencode-v2`; Windows ZIP downloads for x64 and ARM64. "Windows package managers are not supported" [OC-INTRO].
- **First prompt:** `-p`/`--prompt`; **resume:** `-c`/`--continue`, `-s`/`--session <id>` [OC-SRC].
- **Model:** `--model provider/model` on `opencode run` and `opencode mini`; not on the root command [OC-SRC], [OC-CMD].
- **Permissions:** `--auto` ("Auto-approve permissions that are not explicitly denied"); hidden `--yolo` and `--dangerously-skip-permissions` flags exist [OC-SRC]. Fine-grained rules (`allow`, `ask`, `deny`) live in configuration [OC-PERM].
- **Windows:** "OpenCode runs on macOS, Linux, and Windows, on ARM64 and x64 CPUs" [OC-INTRO]. An older page still served at `/docs/windows-wsl/` recommends WSL; the two conflict.
- **State:** a shared background server per user owns sessions and permissions; the database path is printed by `opencode debug paths db`; `opencode run --format json` [OC-CLI], [OC-CMD]. Event names for plugins were not read.
- **Version and update:** `opencode upgrade [version]` [OC-SRC]. The version flag was not read.

### Grok Build (also where Cursor CLI now points)

- **Install:** `curl -fsSL https://x.ai/cli/unified/install.sh | bash`; PowerShell `irm https://x.ai/cli/unified/install.ps1 | iex` [GK-OVER].
- **First prompt:** unknown for interactive use (`-p` is non-interactive) [GK-HEAD]; **resume:** `-c`/`--continue`, `-r`/`--resume [id]`; **model:** `-m`/`--model` [GK-REF].
- **Permissions:** modes Ask, Auto (a classifier approves safe tools) and Always-approve; the only start flag documented is `--always-approve` (alias `--yolo`); `--allow`/`--deny` rules; `--dangerously-skip-permissions` accepted as an alias [GK-REF], [GK-PERM].
- **Windows:** "On Windows, use PowerShell or WSL"; Linux needs glibc 2.28+, musl is not supported [GK-OVER].
- **State:** hooks in `~/.grok/hooks/*.json` and `<project>/.grok/hooks/*.json` (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `Notification`); it also reads Claude Code hooks from `.claude/settings.json` [GK-HOOKS]. `-p --output-format streaming-json` [GK-HEAD]. `grok export <session-id>` writes a transcript [GK-REF].
- **Usage:** `/usage` shows credit usage [GK-OVER].
- **Version and update:** `grok version`; `grok update` (`--check`, `--version <V>`) [GK-REF].
- **Cursor CLI:** `cursor.com/docs/cli/...` redirects to `docs.grok.com/build/...`, and `cursor.com/cli` says "Cursor is now Grok Build". The names `cursor-agent` and `agent` are documented only as the program that runs self-hosted workers [GK-WORKER]. No separate interactive Cursor CLI was found.

### GitHub Copilot CLI

- **Install:** `npm install -g @github/copilot` (Node.js 22+); `winget install GitHub.Copilot`; `brew install --cask copilot-cli`; script `curl -fsSL https://gh.io/copilot-install | bash` (macOS and Linux) [CP-INSTALL].
- **First prompt:** `-i PROMPT` / `--interactive=PROMPT`; **resume:** `--continue`; **model:** `--model=MODEL` [CP-REF].
- **Permissions:** asks by default; `--allow-tool`, `--deny-tool`; `--allow-all-tools`; `--allow-all` (alias `--yolo`, also `COPILOT_ALLOW_ALL`); `--mode interactive | plan | autopilot`; `--no-ask-user` [CP-REF].
- **Windows:** supported. The docs require PowerShell and say Windows PowerShell 5.1 also works [CP-INSTALL]; the README says "PowerShell v6 or higher" [CP-README]. The two conflict.
- **State:** hooks exist (repository hooks, trust per folder); `--output-format json` gives JSON lines; logs in `~/.copilot/logs/`; settings in `~/.copilot/settings.json` [CP-REF]. Hook event names and the session store were not read.
- **Version and update:** `copilot version` or `-v`; `copilot update` [CP-REF].

### Amp

- **Install:** `curl -fsSL https://ampcode.com/install.sh | bash`; Windows `powershell -c "irm https://ampcode.com/install.ps1 | iex"`; `brew install ampcode/tap/ampcode` [AMP-CLI].
- **First prompt:** text piped to `amp` becomes the first message of an interactive session; `-x` runs one message and exits [AMP-CLI], [AMP-EXEC].
- **Resume:** `amp threads continue T-…` with a thread id [AMP-THREADS]. Resuming the latest without an id: unknown. **Model and permission flags:** unknown.
- **Windows:** "The CLI supports macOS, Linux, and Windows through WSL" [AMP-CLI], although a PowerShell installer is published.
- **State, usage, version, update:** unknown.

### Aider

- **Install:** `curl -LsSf https://aider.chat/install.sh | sh`; Windows `powershell -ExecutionPolicy ByPass -c "irm https://aider.chat/install.ps1 | iex"`; or `uv tool install` / `aider-install` with Python [AI-INSTALL].
- **First prompt:** unknown for interactive use; `--message` sends one message and exits. **Resume:** `--restore-chat-history` restores earlier messages; there is no session id. **Model:** `--model` [AI-OPT].
- **Permissions:** `--yes-always` answers every confirmation with yes [AI-OPT]. No finer modes were found.
- **Windows:** installer published; a support statement was not found.
- **State:** chat history in `.aider.chat.history.md`; `--notifications` and `--notifications-command` when it waits for input [AI-OPT]. Hooks or a JSON stream: unknown.
- **Version and update:** `--version`; `--upgrade`; `--check-update` [AI-OPT].

### Goose

- **Install:** CLI script `curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash`; `brew install block-goose-cli`; Windows `download_cli.ps1` from PowerShell, or from Git Bash [GO-INSTALL].
- **First prompt:** `goose run -t "<text>" -s` (`-s`/`--interactive` stays in the session afterwards); **resume:** `goose session --resume`; **model:** `--provider` and `--model` on `goose run` [GO-CLI].
- **Permissions:** not start flags. The mode is `auto` (default, fully autonomous), `approve`, `smart_approve` or `chat`, set with the `GOOSE_MODE` variable, with `/mode` in a session or in configuration [GO-ENV], [GO-PERM], [GO-CLI].
- **Windows:** CLI installs from PowerShell into `%USERPROFILE%\.local\bin` [GO-INSTALL].
- **State:** `goose run --output-format stream-json` [GO-CLI]. Hooks: unknown.
- **Version and update:** `goose --version`; `goose update` (`--canary`) [GO-CLI].

### Qwen Code

- **Install:** standalone script for Linux and macOS, PowerShell script for Windows (both on the vendor's storage, linked from the README); `npm install -g @qwen-code/qwen-code@latest` (Node.js 22+); `brew install qwen-code` [QW-README].
- **First prompt:** `-i`/`--prompt-interactive`; **model:** `-m`/`--model` [QW-CFG]. **Resume:** `--continue` and `--resume <sessionId>`, documented in the headless page together with `-p` [QW-HEAD]; use without `-p` was not confirmed.
- **Permissions:** `--approval-mode plan | default | auto-edit | auto | yolo`; `--yolo`. With no flag, sessions in trusted folders start in `auto` [QW-CFG], [QW-APPR].
- **Windows:** PowerShell installer published; a support statement was not found.
- **State:** hooks in `.qwen/settings.json` (`PreToolUse` and others) [QW-HOOKS]; sessions as JSON lines under `~/.qwen/projects/<sanitized-cwd>/chats`; `--output-format stream-json` [QW-HEAD].
- **Version and update:** `--version` [QW-CFG]; update command unknown.

### Kiro CLI

- **Install:** `curl -fsSL https://cli.kiro.dev/install | bash`; PowerShell `irm 'https://cli.kiro.dev/install.ps1' | iex`; a Windows x64 MSI [KI-CLI].
- **First prompt:** `kiro-cli chat [OPTIONS] [INPUT]`, positional; **resume:** `kiro-cli chat --resume` (previous conversation in the directory), `--resume-id <ID>`; **model:** `--model` [KI-REF].
- **Permissions:** `--trust-all-tools`; `--trust-tools` (ignored by the interactive V3 harness) [KI-REF]. A middle mode was not found.
- **Windows:** native installer and MSI [KI-CLI].
- **State:** hooks are part of the shared harness [KI-CLI]; `--output-format stream-json` for headless runs [KI-REF]; sessions saved per directory in a database [KI-SESS]; log file at `%TEMP%\kiro-log\logs\kiro-chat.log` on Windows [KI-SETUP].
- **Version and update:** `kiro-cli --version` (`-V`) [KI-REF]; update command not read.

### Droid (Factory)

- **Install:** `curl -fsSL https://app.factory.ai/cli | sh`; Windows `irm https://app.factory.ai/cli/windows | iex`; `brew install --cask droid`; `npm install -g droid` [DR-QUICK].
- **First prompt:** `droid "query"`; **resume:** `droid --resume [sessionId]` (defaults to the last modified); **model:** `-m`/`--model` [DR-REF].
- **Permissions:** `--auto low | medium | high` and `--skip-permissions-unsafe`. The flag table is titled "Droid CLI flags", but every example uses `droid exec`; use with the interactive command was not confirmed [DR-REF].
- **Windows:** native installer; the binary is `droid.exe` [DR-QUICK], [DR-REF].
- **State:** hooks are mentioned [DR-REF]; details, session location and stream format were not read.
- **Version and update:** `droid -v`; `droid update` (`--check`, `-v <version>`). Builds installed through npm have automatic updates turned off [DR-REF].

### Kimi Code

- **Install:** `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`; PowerShell `irm https://code.kimi.com/kimi-code/install.ps1 | iex`; `brew install kimi-code`; `npm install -g @moonshot-ai/kimi-code`. The older Python `kimi-cli` is archived [KM-OLD], [KM-README].
- **First prompt:** unknown for interactive use (`-p`/`--prompt` is non-interactive); **resume:** `-c`/`--continue`, `-S`/`--session [id]`; **model:** `-m`/`--model` [KM-REF].
- **Permissions:** default asks; `--yolo` is the *middle* mode ("routine edits and commands run automatically; risky actions, questions, and plans still ask"); `--auto` never asks; `--plan` [KM-REF]. The names are the opposite of what other agents use.
- **Windows:** supported, but "install Git for Windows before first launch because Kimi Code CLI uses the bundled Git Bash as its shell environment" [KM-README].
- **State:** lifecycle hooks [KM-README]; `--output-format stream-json` with `--prompt`; `kimi web` runs a local REST and WebSocket service; `kimi acp` [KM-REF].
- **Version and update:** `kimi --version` (`-V`) [KM-REF]; upgrade steps are in its getting-started guide, not read.

### Pi

- **Install:** `curl -fsSL https://pi.dev/install.sh | sh`; Windows `powershell -c "irm https://pi.dev/install.ps1 | iex"`; `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`. Needs Node.js 22.19+, which the installers can install [PI-README].
- **First prompt:** `pi [options] [--] [@files...] [messages...]`, positional; **resume:** `-c`/`--continue`, `-r`/`--resume` (selector); **model:** `--model <pattern>`, `--provider` [PI-CLI].
- **Permissions:** none. "Pi does not ask before every tool call" [PI-README].
- **Windows:** installer published and named in the README [PI-README].
- **State:** `--mode json` (JSON lines) and `--mode rpc` (commands on standard input, events on standard output); configuration and default session storage under `~/.pi/agent` [PI-CLI].
- **Version and update:** `pi update` [PI-README]; version flag not read.

### Antigravity CLI

- **Install:** unknown. The command was not captured from the pages read; the troubleshooting page says the installer places the binary in `~/.local/bin` or `C:\Users\<username>\AppData\Local\agy\bin` [AG-TROUBLE].
- **First prompt:** `-i`/`--prompt-interactive`; **resume:** `-c`/`--continue`, `--conversation <id>`; **model:** `--model` [AG-REF].
- **Permissions:** `--mode` with `accept-edits` or `auto` (`auto` needs the terminal sandbox and is not available to business accounts; the page summary also lists `plan`); `--dangerously-skip-permissions` [AG-REF].
- **Windows:** the Windows install path and Windows Credential Manager are documented [AG-TROUBLE].
- **State:** `-p --output-format stream-json` [AG-HEAD]. Hooks: unknown.
- **Usage:** documentation pages for `/usage`, `/credits` and `/statusline` exist; they were not read.
- **Version and update:** `agy update` [AG-REF]; version flag not read.

## Proposed BUILTINS

Entries follow the shape in `server/lib/agents.js`. This block is a proposal to review, not code to paste: after each entry, every field is marked **verified** (a source above states it) or **unknown** (left empty on purpose). `detect` is `activity` throughout, because none of these agents is wired to ghostdev's hooks yet.

```js
// Complete: every field has a source.
{ id: 'copilot', name: 'GitHub Copilot CLI', command: 'copilot', args: [],
  promptArg: 'flag:-i', resumeArgs: ['--continue'],
  permissionModes: { manual: [], auto: [], yolo: ['--allow-all'] },
  modelArg: 'flag:--model', detect: 'activity' },

{ id: 'qwen', name: 'Qwen Code', command: 'qwen', args: [],
  promptArg: 'flag:--prompt-interactive', resumeArgs: ['--continue'],
  permissionModes: { manual: ['--approval-mode', 'default'], auto: ['--approval-mode', 'auto-edit'], yolo: ['--approval-mode', 'yolo'] },
  modelArg: 'flag:--model', detect: 'activity' },

{ id: 'kiro', name: 'Kiro CLI', command: 'kiro-cli', args: ['chat'],
  promptArg: 'positional', resumeArgs: ['--resume'],
  permissionModes: { manual: [], auto: [], yolo: ['--trust-all-tools'] },
  modelArg: 'flag:--model', detect: 'activity' },

{ id: 'pi', name: 'Pi', command: 'pi', args: [],
  promptArg: 'positional', resumeArgs: ['--continue'],
  permissionModes: null,
  modelArg: 'flag:--model', detect: 'activity' },

{ id: 'antigravity', name: 'Antigravity CLI', command: 'agy', args: [],
  promptArg: 'flag:--prompt-interactive', resumeArgs: ['--continue'],
  permissionModes: { manual: [], auto: ['--mode', 'accept-edits'], yolo: ['--dangerously-skip-permissions'] },
  modelArg: 'flag:--model', detect: 'activity' },

// One field missing.
{ id: 'grok', name: 'Grok Build', command: 'grok', args: [],
  promptArg: 'none', resumeArgs: ['--continue'],
  permissionModes: { manual: [], auto: [], yolo: ['--always-approve'] },
  modelArg: 'flag:--model', detect: 'activity' },

{ id: 'kimi', name: 'Kimi Code', command: 'kimi', args: [],
  promptArg: 'none', resumeArgs: ['--continue'],
  permissionModes: { manual: [], auto: ['--yolo'], yolo: ['--auto'] },
  modelArg: 'flag:--model', detect: 'activity' },

{ id: 'droid', name: 'Droid', command: 'droid', args: [],
  promptArg: 'positional', resumeArgs: ['--resume'],
  permissionModes: { manual: [], auto: ['--auto', 'medium'], yolo: ['--skip-permissions-unsafe'] },
  modelArg: 'flag:--model', detect: 'activity' },
```

| Entry | command | promptArg | resumeArgs | permissionModes | modelArg |
|---|---|---|---|---|---|
| `copilot` | verified | verified (`-i PROMPT`) | verified | `manual` and `yolo` verified; `auto` unknown, left empty (no documented edit-only mode) | verified as `--model=MODEL`; the form with a space is unknown |
| `qwen` | verified | verified | verified with `-p`; interactive use unknown | verified. With no flag Qwen starts in its own `auto` mode, so `manual` must pass `default` | verified |
| `kiro` | verified | verified | verified as `kiro-cli chat --resume`; ghostdev appends `resumeArgs` after `args` (`server/lib/agents.js:115`), which gives that order | `yolo` verified; `manual` is the default; `auto` unknown | verified |
| `pi` | verified | verified | verified | verified: it has no permission prompts, so ghostdev's modes do not apply | verified |
| `antigravity` | verified (`agy`) | verified | verified | verified; the install command is unknown | verified |
| `grok` | verified | **unknown**, set to `none` | verified | `yolo` verified; start flags for Ask and Auto unknown | verified |
| `kimi` | verified | **unknown**, set to `none` | verified | verified; note that `--yolo` maps to ghostdev's `auto` and `--auto` to ghostdev's `yolo` | verified |
| `droid` | verified | verified | verified | **unknown for the interactive command**: the flags are shown only with `droid exec` | verified (`-m`, `--model`) |

Not proposed, with the reason:

- **Goose:** starting (`goose run -t … -s`) and resuming (`goose session --resume`) use different subcommands, and the permission mode is an environment variable (`GOOSE_MODE`). The schema has one `args` list and no environment field.
- **Aider:** no documented way to pass a first prompt and stay interactive, and no session to resume; `--restore-chat-history` is the nearest.
- **Amp:** resume without a thread id, the model flag and permission flags are not in the pages read; the vendor says Windows needs WSL.
- **Cursor CLI:** now Grok Build.

Suggested change to an existing entry, to confirm first with `opencode --help`: set `modelArg` of `opencode` to `null` for versions whose root command has no `--model`.

## What native Windows needs

| Agent | Vendor statement | Needs | Documented limits |
|---|---|---|---|
| Claude Code | native, Windows 10 1809+ | Git for Windows recommended; falls back to PowerShell | WinGet installs do not update themselves [CC-SETUP] |
| Codex | native, PowerShell | Windows sandbox; the `elevated` variant needs administrator approval | `unelevated` has weaker network isolation [CX-WIN] |
| Gemini CLI | Windows 11 24H2+ | Node.js 20+ | unknown [GM-INSTALL] |
| opencode | native, x64 and ARM64 | none stated | no Windows package manager; an older page recommends WSL [OC-INTRO] |
| Grok Build | PowerShell or WSL | none stated | unknown [GK-OVER] |
| Copilot CLI | native | PowerShell (5.1 or 6+, sources conflict); Node.js 22+ for npm | Entra sign-in only on Windows and macOS [CP-INSTALL] |
| Goose | native CLI | PowerShell or Git Bash | PATH must be added by hand [GO-INSTALL] |
| Kiro CLI | native, MSI for x64 | none stated | unknown [KI-CLI] |
| Droid | native | none stated | some shortcuts differ on Windows [DR-QUICK] |
| Kimi Code | native | **Git for Windows** (uses its Git Bash as shell) | [KM-README] |
| Pi | native installer | Node.js 22.19+ (installer can add it) | unknown [PI-README] |
| Antigravity CLI | Windows paths documented | none stated | `auto` mode needs a terminal sandbox [AG-TROUBLE], [AG-REF] |
| Qwen Code | installer only | Node.js 22+ for npm | unknown [QW-README] |
| Aider | installer only | Python (installed by the script) | unknown [AI-INSTALL] |
| Amp | **WSL** | WSL; WezTerm or Alacritty recommended over Windows Terminal | [AMP-CLI] |

Three agents depend on a POSIX shell from Git for Windows (Claude Code optionally, Kimi Code always, Goose optionally). A ghostdev Windows app that defaults to PowerShell should detect Git for Windows and say so when an agent needs it. This is the author's inference.

## Not verified

- **Nothing was run.** Flags come from documentation and, for opencode, from source on the `dev` branch. Installed releases can differ. Before adding an entry, run the tool's `--help`.
- **opencode `--model` on the root command.** Absent in the source read; older releases may still accept it. Also unread: its version flag and its plugin event names.
- **First prompt in interactive mode** for Grok Build, Kimi Code and Aider.
- **Droid permission flags** with the interactive command.
- **Qwen `--continue` and Kiro `--resume`** were read in documentation, not tried.
- **Copilot `--model MODEL` with a space** (documented with `=`), its hook events and its session store.
- **Amp:** model, permissions, resume of the latest thread, version, update, state signals.
- **Antigravity CLI:** install command, version flag, hooks, and the `/usage`, `/credits` and `/statusline` pages.
- **Version flags** for Codex, opencode, Pi and Antigravity; **update commands** for Gemini CLI, Qwen Code, Kiro CLI and Kimi Code.
- **Usage or limit meters** for every agent except Claude Code, Codex and Grok Build: no source was found, which is not the same as "not available".
- **Windows support of Aider and Qwen Code:** only an installer was found.
- **Conflicts left open:** Copilot's PowerShell version (5.1 allowed, or 6+ required); opencode on Windows (native, or WSL recommended); Amp (a PowerShell installer, but "Windows through WSL").
- **Whether a separate Cursor CLI still ships.**

## Checked on a machine after this research (2026-12-28)

- **Gemini CLI 0.74.1** (`npm install -g @google/gemini-cli`): `--prompt-interactive`, `--resume`, `--model` and `--approval-mode` are in its `--help`. "Sign in with Google" with a personal account fails with "This client is no longer supported for Gemini Code Assist for individuals… migrate to the Antigravity suite". It still works with a Gemini API key or Vertex AI, and it picks up `GEMINI_API_KEY` from `~/.env` without asking. It refuses to run headless in a directory that is not trusted (`--skip-trust` or `GEMINI_CLI_TRUST_WORKSPACE=true`).
- **Antigravity CLI 1.6.5** (`curl -fsSL https://antigravity.google/cli/install.sh | bash`, installs `~/.local/bin/agy` and verifies a SHA-512): `--prompt-interactive`, `--continue`, `--model`, `--mode accept-edits` and `--dangerously-skip-permissions` are in its `--help`. No prompt was run with it.
- **The `--ask-for-approval` values of Codex** other than `on-request` and `never` (older values such as `untrusted` are not in the reference read).

## Sources

All fetched on 2026-12-28.

- [CC-CLI] <https://code.claude.com/docs/en/cli-reference.md>; `claude --help` (2.1.358, local)
- [CC-PERM] <https://code.claude.com/docs/en/permission-modes.md>
- [CC-SETUP] <https://code.claude.com/docs/en/setup.md>
- [CC-HOOKS] <https://code.claude.com/docs/en/hooks.md>
- [CC-STATUS] <https://code.claude.com/docs/en/statusline.md>
- [CX-README] <https://github.com/openai/codex/blob/main/README.md>
- [CX-CLI] <https://developers.openai.com/codex/cli.md>
- [CX-REF] <https://developers.openai.com/codex/cli/reference> (and `.md`)
- [CX-WIN] <https://developers.openai.com/codex/windows.md>
- [CX-HOOKS] <https://developers.openai.com/codex/hooks.md>
- [GM-README] <https://github.com/google-gemini/gemini-cli/blob/main/README.md>
- [GM-REF] <https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/cli-reference.md>
- [GM-INSTALL] <https://github.com/google-gemini/gemini-cli/blob/main/docs/get-started/installation.mdx>
- [GM-HOOKS] <https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md>
- [GM-SESSION] <https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/session-management.md>
- [OC-INTRO] <https://opencode.ai/docs/index.md>
- [OC-CLI] <https://opencode.ai/docs/cli.md>
- [OC-CMD] <https://opencode.ai/docs/cli/commands.md>
- [OC-PERM] <https://opencode.ai/docs/permissions/>
- [OC-SRC] <https://github.com/anomalyco/opencode/blob/dev/packages/cli/src/commands/commands.ts>
- [GK-OVER] <https://docs.grok.com/build/overview.md> (reached from <https://cursor.com/docs/cli/overview.md>); <https://cursor.com/cli>
- [GK-REF] <https://docs.grok.com/build/cli/reference.md>
- [GK-HEAD] <https://docs.grok.com/build/cli/headless-scripting.md>
- [GK-PERM] <https://docs.grok.com/build/features/permissions.md> (reached from <https://cursor.com/docs/cli/reference/permissions.md>)
- [GK-HOOKS] <https://docs.grok.com/build/features/hooks.md>
- [GK-WORKER] <https://docs.grok.com/build/agents-window/cloud-agent/self-hosted/worker-reference.md>
- [CP-INSTALL] <https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli>
- [CP-REF] <https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference>
- [CP-README] <https://github.com/github/copilot-cli/blob/main/README.md>
- [AMP-CLI] <https://ampcode.com/docs/markdown/cli>
- [AMP-EXEC] <https://ampcode.com/docs/markdown/cli/execute-mode>
- [AMP-THREADS] <https://ampcode.com/docs/markdown/threads>
- [AI-INSTALL] <https://github.com/Aider-AI/aider/blob/main/aider/website/docs/install.md>
- [AI-OPT] <https://github.com/Aider-AI/aider/blob/main/aider/website/docs/config/options.md>
- [GO-CLI] <https://github.com/block/goose/blob/main/documentation/docs/guides/goose-cli-commands.md>
- [GO-INSTALL] <https://github.com/block/goose/blob/main/documentation/docs/getting-started/installation.md>
- [GO-PERM] <https://github.com/block/goose/blob/main/documentation/docs/guides/managing-tools/goose-permissions.md>
- [GO-ENV] <https://github.com/block/goose/blob/main/documentation/docs/guides/environment-variables.md>
- [QW-README] <https://github.com/QwenLM/qwen-code/blob/main/README.md>
- [QW-CFG] <https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/settings.md>
- [QW-APPR] <https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/approval-mode.md>
- [QW-HOOKS] <https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md>
- [QW-HEAD] <https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/headless.md>
- [KI-CLI] <https://kiro.dev/docs/cli.md>
- [KI-REF] <https://kiro.dev/docs/reference/cli-commands.md>
- [KI-SETUP] <https://kiro.dev/docs/cli/setup.md>
- [KI-SESS] <https://kiro.dev/docs/cli/chat/session-management.md>
- [DR-QUICK] <https://docs.factory.ai/cli/getting-started/quickstart.md>
- [DR-REF] <https://docs.factory.ai/reference/cli-reference.md>
- [KM-OLD] <https://github.com/MoonshotAI/kimi-cli/blob/main/README.md>
- [KM-README] <https://github.com/MoonshotAI/kimi-code/blob/main/README.md>
- [KM-REF] <https://moonshotai.github.io/kimi-code/en/reference/kimi-command.md>
- [PI-README] <https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/README.md>
- [PI-CLI] <https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/cli.md>
- [AG-REF] <https://antigravity.google/docs/cli/reference/>
- [AG-HEAD] <https://antigravity.google/docs/cli/headless/>
- [AG-MIG] <https://antigravity.google/docs/cli/gcli-migration/>
- [AG-TROUBLE] <https://antigravity.google/docs/cli/troubleshooting/>
