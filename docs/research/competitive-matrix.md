# Competitive matrix: ghostdev v3 vs Orca vs Deska

Research date: 2026-12-28. Every competitor page cited here was fetched and read on that date. ghostdev claims come from this repository at commit `ccdbf0f`.

**Question:** which functions do Orca and Deska have that ghostdev 3.x lacks, and where is ghostdev ahead? The answer feeds the 3.x roadmap, including a Windows desktop app.

## Short answer

- **Orca** is confirmed as the open-source (MIT) desktop "agent IDE" from Stably, repository `stablyai/orca`. Confidence: high.
- **Deska** is the product at <https://deska.dev> (Spanish site at <https://deska.dev/es>), a proprietary desktop "agentic development environment on an infinite canvas". The product owner confirmed this identification on 2026-12-28.
- **No public source repository of Deska was found.** Its public GitHub repositories hold release binaries (no license) and example panels (MIT). The application itself is proprietary under its terms, so ghostdev can study its documented behaviour but has no licensed source to build on. See [Public repositories of Deska](#public-repositories-of-deska).
- **On Windows both are native desktop apps with a native terminal backend (ConPTY for Orca; a "native pseudo-terminal" for Deska), an `.exe` installer and an update feed on GitHub Releases.** Neither needs WSL. See [Desktop on Windows](#desktop-on-windows-how-each-one-does-it).
- Both competitors are far broader than ghostdev in **distribution** (signed desktop installers, auto-update, mobile apps), **agent coverage**, **structured chat UI**, **issue-tracker and pull-request integration**, **embedded browser** and **remote/multi-machine** operation.
- ghostdev is ahead, or at least distinct, in **web-first self-hosting with no account**, **fan-out with compare and pick**, **crews with a role catalogue and limits**, **checks as a gate on "done"**, **hunk and line staging**, and the **harness manager**.

## Who the competitors are

### Orca

| Fact | Value | Source |
|---|---|---|
| Identity | "Orca lets you run a fleet of bots with your own subscription (e.g. Claude Code, Grok, Agy, Codex). Available on desktop, mobile and remote runtime." | [O-API] |
| Repository | `stablyai/orca`, created 2026-03-17, 220,586 stars, not archived | [O-API] |
| License and price | MIT, "free and open source". No pricing page exists (`orca.dev/pricing` returned 404) | [O-README], [O-API] |
| Latest release | v1.4.326, published 2026-12-28. Stable and RC channels; RC builds "often daily" | [O-API], [O-INSTALL] |
| Desktop platforms | macOS (Apple Silicon, Intel), Windows 10/11 x64 and Windows 11 ARM64 installers, Linux AppImage, `.deb`, `.rpm` (x64 and arm64); Homebrew cask, AUR | [O-DL], [O-INSTALL], [O-README] |
| Signing | macOS "signed and notarized"; Windows code signing through SignPath Foundation | [O-INSTALL], [O-README] |
| Updates | Three modes: Check (default), Install (download, install and relaunch automatically), Off. On Linux only the AppImage updates itself | [O-INSTALL] |
| Mobile | iOS (App Store) and Android (Google Play, APK) companion, in beta | [O-README], [O-MOBILE] |
| Accounts | "local-first and sign-in is optional"; Slack, GitHub, Linear and webhook connectors for bots go through "Orca Cloud" and need sign-in | [O-MDM], [O-BOTS], [O-BOTSEC] |
| Framework | Electron (the install page calls it "Electron-based") | [O-INSTALL] |

### Deska (deska.dev, confirmed by the product owner)

| Fact | Value | Source |
|---|---|---|
| Identity | "Deska is an agentic development environment on an infinite canvas. Give each task its own git worktree and its own agent" | [D-LLMS] |
| License | Proprietary: the app "remain[s] owned by us or our licensors". The terms name the company "Pasho". Example panels are MIT | [D-TERMS], [D-LLMS] |
| Price (individual) | Free ($0, one linked computer, 5 Dex messages a day, 10 dictation minutes a month); Pro $9/month (phone and browser access, push, unlimited computers); Cloud $29/month (dedicated cloud computer) | [D-PRICING] |
| Price (team) | Standard $29, Premium $69, Max $119 per person a month, minimum 2 seats; Enterprise custom | [D-PRICING] |
| Desktop platforms | macOS (Apple Silicon, Intel), Windows 10/11 x64, Linux AppImage and `.deb` | [D-DL], [D-START] |
| Windows packaging | A ZIP holding `Deska-Setup.exe`. SmartScreen "may show Windows protected your PC" | [D-START], [D-UPD] |
| Signing | macOS builds "are notarized". Windows signing is not stated | [D-START] |
| Updates | Checks on its own, never installs without a click on Download; a finished download installs on the next quit. Unsupported versions force the download | [D-UPD] |
| Mobile and web | Web app at `app.deska.dev`, Android APK; opening a computer remotely and push need a paid plan | [D-DL], [D-MOBILE] |
| Accounts | "Account sign-in is required to finish setup" | [D-START] |
| Version seen | Desktop 2.12.0 in the release notes; the newest public release on GitHub is v2.11.0 (2026-12-22) | [D-NEW], [D-REL] |

Conflict between Deska's own pages: the download and mobile pages say iOS is "Soon" ([D-DL], [D-MOBILE]); the docs index says the mobile app is "available, as an iOS beta on TestFlight and an Android APK" ([D-LLMS]).

Other candidates for "Deska" that a search returned and were rejected: "Desk" (a macOS-only MIT workspace listed at <https://www.everydev.ai/tools/desk>, a different name and no Windows build) and Anthropic's Claude Code desktop app (a different name). Neither page was opened beyond the search result.

## Desktop on Windows: how each one does it

The owner decided that ghostdev's Windows app will have a native backend, without WSL. This is what the two competitors do. Descriptions are in the author's words; no code was copied.

| Aspect | Orca | Deska |
|---|---|---|
| Shell framework | Electron 45 with React 19, built with electron-vite; the editor is Monaco and the terminal view is xterm.js [O-PKG] | Not stated. The release files follow the electron-builder layout (`latest.yml`, `.blockmap`, `Deska-Setup-<version>.exe`), which points to Electron; this is an inference [D-REL]. The editor is Monaco [D-EDITOR] |
| Terminal backend on Windows | A small native program written in Rust (`orca-terminal-host`) opens Windows pseudo-consoles (ConPTY) directly, starts each child suspended inside a Job Object that kills the process tree when closed, and reports output and exit. `node-pty` is the fallback when the native host cannot start [O-PTY], [O-ARCH] | "A native pseudo-terminal runs the shell you use". The library is not stated [D-TERM] |
| Who owns the terminals | A detached terminal daemon holds sessions, scrollback and screen state, so terminals survive an app restart; the Rust host keeps the ConPTY handles alive even while the daemon itself is upgraded. Processes talk over named pipes on Windows (Unix sockets elsewhere), restricted to the owner and with a token [O-ARCH], [O-PTY] | Background work continues with every window closed, from a tray icon; quitting stops it. Deska records every process a task starts and ends leftovers after a crash before the task continues [D-AUTO], [D-CODING] |
| Shells offered | PowerShell or CMD, and WSL when available [O-INSTALL], [O-SET] | PowerShell or CMD [D-TERM], [D-TERMS-DOC] |
| WSL | Optional: a WSL 2 distro can be added as a host, with a small Orca server inside it. Not needed for normal use [O-WSL] | Optional: WSL is one of the "computer kinds". Not needed for normal use [D-COMP] |
| Agent conversations after a restart | Running agents keep running across an app quit (the daemon owns them); chat sessions are restored [O-RESTORE], [O-CHAT] | On Windows, Claude Code, Codex and Antigravity resume their own conversation; Cursor, OpenCode and Pi resume the most recent one in the folder; Gemini CLI shows saved scrollback [D-TERMS-DOC] |
| Installer | NSIS installer built with electron-builder, assisted (not one-click): it asks for the folder, supports a silent install with a target folder, and always creates a desktop shortcut. Separate x64 and ARM64 installers [O-BUILD], [O-INSTALL], [O-DL] | `Deska-Setup-<version>.exe` for x64, also offered inside a ZIP on the download page. No ARM64 build is listed [D-REL], [D-START] |
| Code signing | Installers and the bundled executables are signed through SignPath in CI; the updater checks the publisher name of an update before applying it (dev channels turn the check off) [O-BUILD], [O-README] | Not stated. SmartScreen "may not yet recognize a new version" [D-START], [D-UPD] |
| Command line on Windows | A native `orca.exe` launcher is bundled, so it "runs without the Visual C++ Redistributable"; Orca keeps it first on the PATH of its terminals [O-BUILD], [O-INSTALL], [O-CLI] | unknown |
| Agent state hooks on Windows | A small signed native executable is installed as the agent hook [O-BUILD] | unknown |
| Update feed | electron-updater reading `latest.yml` (x64) and `latest-arm64.yml` from GitHub Releases of `stablyai/orca`; stable and RC channels [O-PKG], [O-BUILD], [O-API] | `latest.yml` on GitHub Releases of `0xPasho/deska-releases`, plus an `update-policy.json` per release giving, per operating system, a minimum OS version, a rollout percentage and a fallback version [D-REL] |
| Update behaviour | Three modes: Check (default), Install (download, install, relaunch) and Off; an optional delay of 1 to 30 days after a release; it waits while installing would kill a live terminal; a team policy can require updates [O-INSTALL], [O-SET] | Checks by itself, downloads only on a click, installs on the next quit or on "Restart now", and says how many working agents a restart stops. A version the online services no longer support forces the download [D-UPD] |
| Things the installer leaves in the user profile | Settings, update downloads and a copy of the terminal host (so the host survives an update of the app folder) [O-INSTALL] | A data folder for workspaces; its location was not read [D-LLMS] |
| Installing the agents | Not read | Installs Claude Code, Codex, OpenCode, Pi and Kimi Code through npm in the background, installing Node.js first with its Windows installer when missing [D-TROUBLE], [D-CODING] |
| Known Windows problems they document | A "WSL move" blocks updates while active [O-INSTALL] | Agents closing with error `0xC0000409` when Windows runs out of memory; an OpenCode install that cannot start when npm skips its setup step [D-TROUBLE] |

What this suggests for ghostdev's native Windows backend (the author's inference, not a competitor fact):

1. **tmux has no native Windows build**, and ghostdev's sessions are tmux sessions. Both competitors replace that role with their own long-lived process that owns pseudo-consoles (ConPTY) and keeps scrollback. ghostdev needs the same: a session host for Windows that survives closing the window.
2. **Tie child processes to a Job Object** (or equivalent), as Orca does, so that stopping a session stops the whole process tree. Deska documents the same concern from the other side: it tracks every process a task starts.
3. **Keep the session host outside the folder the updater replaces**, and make updates wait for, or warn about, running agents. Both competitors do one of the two.
4. **Sign the installer and every bundled executable.** Deska's documentation spends several paragraphs on SmartScreen warnings; Orca's has none.
5. **electron-builder with NSIS and a `latest.yml` feed on GitHub Releases** is the path both appear to use, and it works with a free public releases repository.

## Public repositories of Deska

Searched: the links on deska.dev pages, the GitHub account those pages link to, a GitHub repository search for "deska", and the GitHub accounts `deska`, `deskadev`, `deska-dev`, `deska-app` and `getdeska`.

| Repository | Content | License | Linked from deska.dev? |
|---|---|---|---|
| <https://github.com/0xPasho/deska-panels-examples> | "Open source example community panels for Deska, each teaching a different part of the panel SDK" | MIT (as reported by GitHub; the LICENSE file was not opened) | yes, from the release notes page [D-NEW] |
| <https://github.com/0xPasho/deska-releases> | Release binaries only. The repository holds one file, a README of one line saying it contains the distributable binaries of the app. Releases v2.10.0 and v2.11.0 carry the installers and update manifests | none (GitHub reports no license) | not found in the pages read; attributed to Deska because it is in the same account and its files are named Deska [D-REL] |
| Source code of the Deska application | **not found** | The terms say the application remains "owned by us or our licensors" [D-TERMS] | no |

- The account `0xPasho` ("pasho(brandon)", site pasho.dev) matches the company name "Pasho" in Deska's terms [D-TERMS], [D-GH]. Its 38 public repositories were listed; none other is named after Deska.
- The GitHub accounts `Deska` and `deskadev` exist, have no public repositories and show no relation to the product. `deska-dev`, `deska-app` and `getdeska` do not exist.
- The Discord server linked from every page (<https://discord.gg/jV8WchQMb8>) was not opened; a repository could be shared there.
- GitLab and other hosts were not searched beyond the links on the site.

Consequence: what ghostdev can reuse from Deska is the MIT example panels and what its documentation describes. If the owner has access to a private Deska repository, its license terms need to be checked before anything is taken from it.

## Feature matrix

Status: **yes**, **partial**, **no**, **unknown** (no source found; not the same as "no"). A competitor's "no" is used only where its own documentation says so. For ghostdev, the source is this repository.

### Workspaces and agents

| Feature | ghostdev v3 | Orca | Deska |
|---|---|---|---|
| One git worktree and branch per task | yes (`docs/workspaces.md`) | yes [O-WT] | yes [D-PAR] |
| Setup command and ignored files copied into new worktrees | yes (setup command, `.worktreeinclude`) | yes (`orca.yaml`, `.worktreeinclude`) [O-YAML] | yes (`deska.json`); copying ignored files unknown [D-PAR] |
| Start a workspace from a pull request | no | yes (`--pr`) [O-CLI] | yes [D-PAR] |
| Built-in agents | partial: Claude Code, Codex, Gemini CLI, opencode, shell, custom command lines (`server/lib/agents.js:16-39`) | yes: 40+ named agents plus any CLI agent [O-README] | yes: 10 structured agents, others in a terminal [D-LLMS] |
| Structured chat view of an agent (not a raw terminal) | no | yes, for 22 named agents, switchable with the CLI [O-CHAT] | yes: steps as rows, plan and question cards [D-TASKS] |
| Queue or steer a running turn, plan-first turn | no (terminal only) | unknown | yes [D-TASKS] |
| Session state (working, waiting, permission, done, failed) | yes (hooks for Claude Code, inferred for others) | yes [O-PAR], [O-HOOKS] | yes [D-INBOX] |
| Permission modes per task | yes (`manual`, `auto`, `yolo`) | unknown | yes, four modes; destructive requests need a click [D-APPR] |
| Answer a permission request without opening the session | yes (peek, inbox) | yes (mobile reply, feed) [O-MOBILE], [O-FEED] | yes (inbox, phone) [D-INBOX] |
| Usage and rate-limit meters | partial: Claude Code only (`web/js/topbar/usage.js`) | yes, 14 providers [O-USAGE] | yes: Claude Code, Codex, Cursor, Antigravity, with pace warning [D-USAGE] |
| Models of other providers (DeepSeek and others) with a key, balance, cost and a cap | yes: seven presets, driven by Claude Code or Qwen Code, tested against a stand-in only (`docs/providers.md`) | unknown | unknown |
| Several accounts of one agent | no | yes (account switching, Codex hot-swap) [O-README] | yes [D-ACC] |
| Sessions survive closing the app | yes (tmux; closing a tab only detaches) | yes (a daemon owns the terminals) [O-RESTORE] | yes (background work with every window closed) [D-AUTO] |
| Sessions or conversations survive a reboot | partial: tabs and panes stay, each session is resumed on request or at startup; agents continue their conversation (Claude Code, Codex and Antigravity that very one, the others the latest of the folder), shells start empty and scrollback is lost (`docs/resume.md`). Tested with stand-in CLIs, not with real ones, a real reboot or Windows | partial: layout, scrollback and chat state are restored [O-RESTORE], [O-CHAT] | partial: agent CLIs resume their conversation [D-TERM] |
| Idle agents put to sleep and resumed | partial: Claude Code and Codex only, off by default (`docs/resume.md`); tested with stand-in CLIs | partial (experimental, off by default) [O-HIB] | unknown |

### Review and source control

| Feature | ghostdev v3 | Orca | Deska |
|---|---|---|---|
| Changes panel, unified and side-by-side diff | yes | yes [O-DIFF] | yes [D-SC], [D-GIT] |
| Stage and discard by hunk and by line | yes | unknown (file staging documented) [O-DIFF] | partial: per file; a revert arrow per hunk [D-SC], [D-GIT] |
| Notes on diff lines sent to the agent | yes | yes (Annotate AI Diff) [O-ANN] | unknown |
| Generated commit message | yes | yes [O-COMMIT] | yes [D-SC] |
| Commit, push, pull, create a pull request | yes (pull requests through `gh`) | yes: GitHub, GitLab, Bitbucket Cloud; stacked pull requests [O-COMMIT], [O-GH] | yes: one run for commit, push and pull request [D-SC] |
| Pull request checks shown in the app | no | yes [O-GH], [O-WT] | yes [D-SC] |
| Send failing CI checks or review comments to the agent | no | yes [O-README] | unknown |
| Merge the pull request from the app | no | unknown | yes ("Merge when ready") [D-SC] |
| Merge-conflict resolution UI | partial (conflicts are listed; `web/js/diff/commit.js`) | yes (three-way view) [O-DIFF] | unknown |
| Image diffs | yes (side by side and a slider, with dimensions and sizes; SVG as a picture or as text; `docs/search.md`) | yes [O-DIFF] | partial (compare two versions of a picture) [D-THREADS] |
| Issue trackers (browse, create, start a workspace from an issue) | no | yes: GitHub, Linear, Jira, GitLab [O-README], [O-WT] | yes: GitHub, GitLab, Linear, Jira [D-ISSUES] |

### Orchestration

| Feature | ghostdev v3 | Orca | Deska |
|---|---|---|---|
| Same prompt to several agents (fan-out) | yes, 2 to 8 variants in one action | partial: a manual recipe (three worktrees, send the prompt to each) [O-PAR] | partial: "Start & new" opens the next draft on the same agent and model [D-PAR] |
| Compare results side by side and pick one | yes | partial: inspect each diff by hand [O-PAR] | unknown |
| Task board with dependencies and human approval | yes | partial: workspace card statuses; tasks with dependencies and decision gates in experimental orchestration, whose panel is "temporarily unavailable" [O-CKPT], [O-ORCH] | partial: inbox bands; "Dex Tickets" shared board on team seats [D-INBOX], [D-PRICING] |
| Teams of agents with roles and delegation | yes (crews: lead, members, 96 roles, 9 templates, limits) | partial: coordinator and workers (experimental); bots and group chats [O-ORCH], [O-BOTS] | yes: "Dex's agents" with name, role and model, packs by trade [D-DEX] |
| Standing objectives that an agent plans for on a schedule, with approval and usage ceilings | yes (companies; run with stand-in agents only) | not looked up | not looked up |
| Messages between agents | yes | yes (`orca orchestration send`) [O-ORCH] | unknown |
| Command for agents to drive the app | yes (`ghostdev`) | yes (`orca` CLI and skills) [O-CLI] | partial (community panels expose an MCP to tasks) [D-LLMS] |
| Automations: schedule, interval, manual | yes | yes (presets, cron, RRULE, time zone, precheck command) [O-AUTO] | yes (once, interval from one second, calendar, on a change) [D-AUTO] |
| Automations triggered by events | partial (`workspace-ready`, `workspace-archived`, `notice`) | yes (pull request opened, check failed, webhook) [O-README] | partial (a read-only command whose answer changed) [D-AUTO] |
| Checks as a gate on "done" (tests must pass) | yes | unknown (CI checks are shown, a local gate is not documented) | unknown |
| File checkpoints and rewind | yes | partial: "Rewind to here" in chat; whether files are restored is unknown. "Worktree checkpoints" are status comments, not snapshots [O-CHAT], [O-CKPT] | yes: each turn saved to a private git ref and restorable [D-APPR] |
| Activity timeline per workspace | yes | partial (agents feed across worktrees) [O-FEED] | partial (task conversation replayed from a durable log; run timeline for automations) [D-INBOX], [D-AUTO] |
| Editor for the agent's configuration (memory, hooks, MCP, permissions) | yes (harness manager, Claude Code) | unknown (reads `.claude/` and `.codex/` and leaves them untouched) [O-HOOKS] | partial (marketplace installs skills and MCP servers) [D-STORE] |
| Chat bots outside the app | partial (Telegram bridge for Claude Code) | yes: Telegram, Feishu/Lark, iMessage, Slack, Discord, GitHub, Linear [O-CONN] | unknown ("Dex Tag" is marked coming soon) [D-PRICING] |

### Interface and tools

| Feature | ghostdev v3 | Orca | Deska |
|---|---|---|---|
| Split panes and tabs | yes | yes, plus several windows [O-PANES] | yes (panels on a canvas) [D-CANVAS] |
| Floating windows or canvas | yes (windows, taskbar, snapping) | unknown | yes (infinite zoomable canvas) [D-CANVAS] |
| Command palette | yes | yes [O-PAR] | yes (also searches terminal output) [D-LLMS] |
| Inbox and notifications | yes (inbox, favicon, browser notification, sound) | yes (system notification, sound, bell, dock badge, feed) [O-NOTIF], [O-FEED] | yes (inbox with snooze, push) [D-INBOX] |
| Code editor | partial (text editor in the file panel) | yes (Monaco, markdown, PDF and image viewers) [O-README] | yes (Monaco, project search, replace) [D-EDITOR] |
| File browser, upload, download | yes | yes [O-README] | yes [D-CANVAS] |
| Give files to an agent, and agents that ask for them | yes (any type and folders, on a terminal, the chat, a workspace or Ghost; `ghostdev files request`; `docs/files-drop.md`; seen with a stand-in agent only) | unknown | unknown |
| Embedded browser per workspace | yes (the agent browser: the server's Chromium, Chrome or Edge, live in a panel or tab, with take-over; and a preview browser for the workspace's local ports with an element picker; console and failed requests through the CLI, no devtools; `docs/agent-browser.md`) | yes (Chromium pane with devtools) [O-BROWSER] | yes [D-BROWSER] |
| Pick a page element and send it to the agent | no | yes (Design Mode) [O-README] | yes [D-BROWSER] |
| Agents drive a browser or desktop apps | partial (a browser, with `ghostdev browser`: open, snapshot, click, type, wait, screenshot, console, network; no sign-in import, no desktop apps; seen with a stand-in agent only) | yes (browser automation, computer use in beta, mobile emulator) [O-CLI], [O-CU], [O-README] | yes (browser panel with imported sign-ins) [D-BROWSER] |
| Preview of a dev server | yes (proxy, off by default; framed in the preview browser or in a new tab) | yes (embedded browser) [O-BROWSER] | yes (browser panel; a tunnel from the phone) [D-TERM], [D-MOBILE] |
| Voice dictation | yes (the browser's Web Speech API, not metered; `docs/dictation.md`) | yes [O-README] | yes (metered: 10 or 500 minutes a month) [D-PRICING] |
| Plugins or marketplace | partial (themes, panels in a sandboxed frame, Claude Code skills and MCP servers, from a folder, a git address or a catalog of three examples; no marketplace, no community plugins; tried with example and test plugins in desktop Chromium, not with a real agent session or a remote git host; `docs/plugins.md`) | yes (1,728 plugins listed) [O-PLUG] | yes (skills, MCP servers, community panels, themes) [D-STORE] |
| Database panel | yes (SQLite, PostgreSQL, MySQL and MariaDB: tables, rows, structure, statements, CSV; read only until allowed; `ghostdev db` for agents; no cell editing; SQLite needs Node 22.16 or `sqlite3` on the server, MySQL its client, and MySQL was seen with a stand-in client only; `docs/database-panel.md`) | unknown | yes (PostgreSQL, MySQL, SQLite) [D-CANVAS] |
| Shared pages made by agents (artifacts) | yes (HTML, Markdown, text, pictures and folders; versions, comments the agent reads, read-only links with an expiry, off by default and only as reachable as the server; no comments from visitors or on a place in the page; `docs/artifacts.md`; seen with a stand-in agent only) | partial (the CLI can "share HTML/Markdown artifacts") [O-CLI] | yes (versions, comments, publish by link) [D-LLMS] |
| Host statistics (CPU, memory, disk) | yes (also Proxmox) | unknown | unknown |
| Interface languages | yes: English, Spanish, Portuguese, French | partial: a language setting exists; the list was not read [O-SET] | partial: site and docs in English and Spanish; the app's language list was not read [D-LLMS] |

### Platforms, distribution and access

| Feature | ghostdev v3 | Orca | Deska |
|---|---|---|---|
| Windows desktop app | partial (an unsigned x64 installer built in CI, preview; `desktop/README.md` says what has run) | yes (x64 and ARM64 installers, signed) [O-DL], [O-README] | yes (x64, ZIP with installer; SmartScreen may warn) [D-START] |
| macOS desktop app | no (what is missing: `docs/desktop-plan.md`, macOS) | yes (signed and notarized) [O-INSTALL] | yes (notarized) [D-START] |
| Linux desktop app | partial (`.deb`, `.rpm` and AppImage, x64: a CI job builds them and starts them on a virtual screen, `.github/workflows/desktop.yml`; that job has not run yet and nobody has used the application on a real desktop) | yes (AppImage, `.deb`, `.rpm`) [O-INSTALL] | yes (AppImage, `.deb`) [D-DL] |
| Auto-update | no (`git pull` and the installer; the desktop app only says that there is a newer version and links to it, once the owner publishes a manifest) | yes (three modes) [O-INSTALL] | yes (download on click, install on quit) [D-UPD] |
| Updates for the agent CLIs | no | yes [O-INSTALL] | yes (Update Center) [D-UPD] |
| Use from a browser | yes (it is a web app) | partial (a "paired web client" comes with the desktop app) [O-RS], [O-WAYS] | yes (`app.deska.dev`, paid plan to open a computer) [D-MOBILE] |
| Installable PWA | yes | unknown | unknown |
| Native mobile app | no (PWA, phone layout with key bar; real phones not tested) | yes (iOS and Android, beta) [O-MOBILE] | partial (Android APK; iOS status conflicts, see above) [D-DL] |
| Push to the phone | partial (Web Push in the PWA, not tried on real phones; Telegram bridge) | yes [O-MOBILE] | yes (paid plan) [D-MOBILE] |
| Reach the machine without opening ports | partial (encrypted relay, off by default: you host it, there is no public one; tried only with a desktop browser as the phone) | yes (relay with outbound connections, or LAN and Tailscale) [O-MOBILE], [O-RS] | yes (encrypted relay) [D-MOBILE] |
| Several machines in one interface | partial (other ghostdev servers paired with a code, and SSH addresses, which need Node.js and tmux there; no VM per workspace; the first tried only with two servers on one computer, SSH only with a stand-in for `ssh`, never over a real connection) | yes (SSH targets, Remote Orca Servers, a cloud VM per workspace on your own cloud account, WSL hosts) [O-WAYS], [O-WSL] | yes (linked computers, including WSL; Deska Cloud) [D-COMP] |
| Hosted compute sold by the vendor | no | no ("Orca does not sell managed VPS hosting") [O-WAYS] | yes ($29 a month) [D-PRICING] |
| Headless server mode | yes (the only mode) | yes (`orca serve`, beta) [O-RS] | unknown |
| Docker image | partial (present, not built or tested for 3.0; `README.md:14`) | unknown | unknown |
| Authentication built in | yes, off by default (`GHOSTDEV_AUTH=password`; passwords only, no single sign-on or second factor; [SECURITY.md](../SECURITY.md#built-in-sign-in)) | yes (pairing links; optional sign-in) [O-RS], [O-MDM] | yes (account required) [D-START] |
| Sharing with other people, with roles | partial (Owner, Editor and Viewer per project; the Viewer is enforced on the server, an Editor has the server user's shell; no shared terminals with the Windows session host; [sharing.md](../sharing.md)) | partial (bots have "Who can ask" settings; team servers) [O-BOTSEC], [O-WAYS] | yes (Editor and Viewer) [D-SHARE] |
| Enterprise policy (MDM) | no | yes [O-MDM] | unknown (an organization can disable telemetry) [D-PRIV] |
| Works without any account or vendor service | yes | partial (local use yes; connectors need Orca Cloud) [O-MDM], [O-BOTSEC] | no [D-START] |
| Telemetry | none documented; the only documented outside request is the public IP lookup, which can be turned off (`README.md:118`) | yes, optional, with opt-out [O-TEL] | yes; the opt-out was not read [D-LOCAL] |
| License | MIT | MIT [O-API] | proprietary [D-TERMS] |
| Price | free | free [O-README] | free tier; $9 to $119 a month [D-PRICING] |

## Gaps, in priority order

What a competitor has and ghostdev does not. Effort: S (days), M (one to three weeks), L (more than a month). These estimates are the author's opinion, not measurements.

| # | Gap | Evidence | Impact for the user | Effort | Area |
|---|---|---|---|---|---|
| 1 | **Desktop app for Windows** (then macOS and Linux) with an installer, code signing and auto-update. ghostdev's backend is Linux-only today; the product owner decided on a native Windows backend (no WSL) with PowerShell as the default shell, see `docs/adr/0001-desktop-app.md` | [O-DL], [O-INSTALL], [O-README], [D-START], [D-UPD]; `README.md:67,90` | Stated product goal. Today a Windows user must run Linux or Docker and a browser | L | desktop, backend |
| 2 | **Structured chat view**: the agent's turn as steps, question and approval cards, queue and steer, plan-first | [O-CHAT], [D-TASKS], [D-APPR] | The main daily surface in both competitors; much easier than a terminal on a phone | L | frontend, backend |
| 3 | **Pull request lifecycle**: CI checks in the app, failing checks and review comments sent to the agent, merge | [O-GH], [O-README], [D-SC] | Closes the loop from task to merged branch without leaving the app | M | backend, frontend |
| 4 | **Issue trackers**: GitHub, GitLab, Linear, Jira; start a workspace from an issue or a pull request | [O-README], [O-WT], [O-CLI], [D-ISSUES] | Work starts where the team already tracks it | M | backend, frontend |
| 5 | **More agents, and usage meters for them**: both list 10 to 40 agents; usage meters cover 4 to 14 providers; several accounts per agent | [O-README], [O-USAGE], [D-LLMS], [D-USAGE], [D-ACC] | Users with Cursor, Copilot, Grok, Amp or Antigravity get state and limits, and can move a task when one account runs out | M | backend |
| 6 | **Push and remote access without setup**: native mobile apps, push, a relay that needs no open port | [O-MOBILE], [D-MOBILE] | Answering an agent from a phone works out of the box. A first step for ghostdev is Web Push in the PWA. Web Push and a self-hosted relay are now built ([remote-access.md](../remote-access.md)); real phones, push through the relay and a relay without set-up are still missing | M (Web Push), L (relay or native app) | frontend, backend |
| 7 | **Sessions that survive a reboot**: restore layout and resume each agent's conversation | [O-RESTORE], [D-TERM]; ghostdev: built, see `docs/resume.md`. Left: scrollback, and trying it with the real CLIs, a real reboot and Windows | Nothing is lost on a restart of the host or container | M | backend |
| 8 | **Embedded browser with element picker**, and browser tools for agents | [O-BROWSER], [O-README], [D-BROWSER] | Front-end work: point at an element, the agent gets selector and HTML; agents verify their own UI changes | L | frontend, desktop |
| 9 | **Several machines**: SSH targets, paired servers, WSL hosts, a VM per workspace | [O-WAYS], [O-WSL], [D-COMP] | One interface for a laptop, a server and a cloud machine. Paired servers are now built ([machines.md](../machines.md)), and so are SSH targets, still to be tried over real SSH; machines through the relay, moving a workspace and a VM per workspace are missing | L | backend |
| 10 | **Built-in authentication and sharing with roles** | [O-RS], [D-SHARE]; `README.md:28` | Safe use beyond localhost without a reverse proxy; inviting a reviewer. Both are now built ([sharing.md](../sharing.md)); HTTPS still needs a proxy, Editors are not isolated from each other, and there are no shared terminals on Windows | M | backend |
| 11 | **Connectors and triggers**: Slack, Discord, GitHub and Linear mentions; automations started by a webhook, a pull request or a failed check | [O-CONN], [O-README] | Agents are reached from the team's chat; automations react to the repository | M | backend |
| 12 | **Code editor and merge tools**: Monaco, project search and replace, three-way conflict view, image diff | [O-DIFF], [O-README], [D-EDITOR] | Small fixes and conflicts are handled without another editor | M | frontend |
| 13 | **Voice dictation** | [O-README], [D-PRICING] | Faster prompts, mostly on a phone | S to M | frontend |
| 14 | **Plugins or a marketplace** (themes, panels, skills, MCP servers) | [O-PLUG], [D-STORE] | Community extensions; installing skills and MCP servers in a click fits the harness manager. The plugin format, installation and confirmation are now built ([plugins.md](../plugins.md)); a marketplace, plugins by others and support for agents other than Claude Code are still missing | L | frontend, backend |
| 15 | **Updates for the agent CLIs** and installing an agent during onboarding | [O-INSTALL], [D-UPD], [D-START] | Less setup; state rules stay in step with the agent version | S to M | backend |
| 16 | **Artifacts**: pages and documents made by agents, with versions and a share link | [D-LLMS], [O-CLI] | Results for people who do not read diffs. Now built ([artifacts.md](../artifacts.md)); a link that works for people outside your network needs a server they can reach | M | backend, frontend |

## ghostdev advantages worth reinforcing

Each is a fact from this repository; "ahead" is relative to what the competitors' pages document.

1. **Web-first and self-hosted, with no account and no vendor service.** Deska requires an account [D-START] and charges for browser and phone access [D-PRICING]; Orca's web client comes with the desktop app [O-RS]. ghostdev is the only one of the three that is a browser app by design.
2. **MIT and free, with no metered features.** Orca is also MIT and free. Deska is proprietary and meters assistant messages, dictation and remote access [D-PRICING].
3. **Fan-out, compare and pick as one feature** (2 to 8 variants). Orca documents it as a manual recipe [O-PAR]; no comparison view was found for Deska.
4. **Crews**: a lead, up to 12 members, 96 catalogue roles, 9 templates, limits on depth, spawns and active agents, approval of spawns. Orca's orchestration is experimental and its panel is unavailable [O-ORCH].
5. **Checks as a definition of done** that blocks a task, with failing output fed back to the agent. No local equivalent was found for either competitor.
6. **Checkpoints** with secret-looking files left out, restore of selected files and an undo of the restore. Deska has per-turn restore [D-APPR]; Orca's file restore is unknown.
7. **Staging by hunk and by line**, and review notes sent to the agent. Line staging was not found for either competitor.
8. **Harness manager** for Claude Code configuration, with secret placeholders, a trash and an audit list. No equivalent editor was found.
9. **Automations with limits** per day, on concurrency and globally, and event triggers inside the app.
10. **Small footprint**: a server with no dependencies and a frontend with no build step (`README.md:161,174`); tmux sessions can be attached from any terminal. Both competitors are large desktop applications.
11. **Telegram bridge**, host statistics including Proxmox, and four interface languages.

## Discrepancy between ghostdev's README and its code

`README.md:61-65` and the "Status" lines of `docs/crews.md`, `docs/checks-and-history.md` and `docs/harness.md` say that crews, checks, checkpoints, the timeline and the harness manager are "API only". The code has screens for all five: `web/js/orch/crews/` (`office.js`, `editor.js`, `assign.js`, `feed.js`), `web/js/insight/` (`activity.js`, `checks.js`, `checkpoints.js`, `overview.js`), `web/js/harness/` (`view.js`, `editor.js`, `mcp.js`, `hooks.js`, `permissions.js`) and sidebar entries in `web/js/sidebar/tools.js:10-16`. They were added by commits `dac3e6d` and `ccdbf0f`. The matrix counts these features as "yes". Whether each screen is complete was not tested: the files were listed, not run.

## Not verified

- **A source repository of Deska.** Not found in public; see the section above. The Discord server and hosts other than GitHub were not checked.
- **That `0xPasho/deska-releases` is Deska's official update feed.** It is not linked from the pages read; the attribution rests on the account and the file names. The download buttons on deska.dev did not expose their target addresses in the page source.
- **Deska's terminal library on Windows** and whether it uses ConPTY. Its site only says "native pseudo-terminal".
- **Every Deska claim rests on Deska's own site.** No independent review, user report or binary was examined. Orca claims rest on its README, its docs and the GitHub API; the app was not installed or run.
- **Deska Windows code signing.** The SmartScreen warning suggests an unsigned or low-reputation installer, but the site does not say. Check by downloading the ZIP and inspecting the signature of `Deska-Setup.exe`.
- **Deska's desktop framework.** Electron is inferred from the release file layout; no installer was downloaded or unpacked. Unpacking `Deska-Setup-2.11.0.exe` (230 MB) would settle it and would also show the signature.
- **Orca's Windows behaviour was read from its repository and docs, not observed.** The version in `package.json` on `main` (1.4.214) differs from the latest release tag (v1.4.326); the build configuration read is the one on `main`.
- **Orca paid plans.** No pricing page exists and the README says free; whether Orca Cloud (used by the connectors) has paid tiers or limits was not found.
- **Orca pages listed in its docs menu but not read:** multi-repo projects, secrets and environment, agent session history, MCP servers, attribution, Linear and Jira drawers (only the README line was read), plugins (build and catalogs), SSH worktrees, skills registry, Design Mode page (README only), Monaco and markdown editors.
- **Deska pages not read in full:** the release notes (750 KB), coding agents, agent threads, remote access, privacy, plans and billing, artifacts, publishing, Dex, hands-free, notes, command palette, and all the panel SDK pages. The FAQ answers are collapsed on the page and were not read.
- **Every "unknown" cell.** In particular: Orca hunk or line staging, merging a pull request from Orca, whether Orca's rewind restores files, an Orca kanban view, Deska diff line notes to the agent, Deska comparison of parallel results, Deska SSH hosts, Deska chat connectors, Deska conflict resolution, local test gates in both.
- **The counts quoted from the pages** (Orca's 220,586 stars and 1,728 plugins, "24 templates" for bots) are as displayed on 2026-12-28 and were not checked elsewhere.
- **ghostdev on Windows through WSL or Docker Desktop** was not tried; the README says the Docker image of 3.0 is not built or tested.
- **Effort estimates** are opinions made without a design.

## Sources

All fetched on 2026-12-28 and read by the author, except where "Not verified" says a page was read only in part.

Orca:

- [O-README] <https://github.com/stablyai/orca> (README at <https://raw.githubusercontent.com/stablyai/orca/main/README.md>)
- [O-API] <https://api.github.com/repos/stablyai/orca> and <https://api.github.com/repos/stablyai/orca/releases>
- [O-DL] <https://orca.dev/download>
- [O-INSTALL] <https://orca.dev/docs/install>
- [O-WAYS] <https://orca.dev/docs/ways-to-run>
- [O-RS] <https://orca.dev/docs/remote-servers>
- [O-WSL] <https://orca.dev/docs/wsl-hosts>
- [O-MOBILE] <https://orca.dev/docs/mobile>
- [O-WT] <https://orca.dev/docs/model/worktrees>
- [O-YAML] <https://orca.dev/docs/model/orca-yaml>
- [O-PANES] <https://orca.dev/docs/model/tabs-panes-splits>
- [O-RESTORE] <https://orca.dev/docs/model/session-restore>
- [O-CHAT] <https://orca.dev/docs/agents/native-chat>
- [O-USAGE] <https://orca.dev/docs/agents/usage-tracking>
- [O-HIB] <https://orca.dev/docs/agents/hibernation>
- [O-HOOKS] <https://orca.dev/docs/agents/hooks-memory>
- [O-DIFF] <https://orca.dev/docs/review/diff-viewer>
- [O-ANN] <https://orca.dev/docs/review/annotate-ai-diff>
- [O-COMMIT] <https://orca.dev/docs/review/commit-push>
- [O-GH] <https://orca.dev/docs/review/github>
- [O-BROWSER] <https://orca.dev/docs/browser/overview>
- [O-CLI] <https://orca.dev/docs/cli/overview>
- [O-ORCH] <https://orca.dev/docs/cli/orchestration>
- [O-AUTO] <https://orca.dev/docs/cli/automations>
- [O-CU] <https://orca.dev/docs/cli/computer-use>
- [O-CKPT] <https://orca.dev/docs/cli/worktree-checkpoints>
- [O-PAR] <https://orca.dev/docs/recipes/parallel-agents>
- [O-BOTS] <https://orca.dev/docs/bots>
- [O-BOTSEC] <https://orca.dev/docs/bots/security>
- [O-CONN] <https://orca.dev/docs/bots/connectors>
- [O-NOTIF] <https://orca.dev/docs/notifications>
- [O-FEED] <https://orca.dev/docs/activity>
- [O-SET] <https://orca.dev/docs/settings>
- [O-MDM] <https://orca.dev/docs/managed-configuration>
- [O-TEL] <https://orca.dev/docs/telemetry>
- [O-PLUG] <https://orca.dev/plugins>
- [O-PKG] <https://github.com/stablyai/orca/blob/main/package.json>
- [O-BUILD] <https://github.com/stablyai/orca/blob/main/config/electron-builder.config.cjs>
- [O-ARCH] <https://github.com/stablyai/orca/blob/main/docs/ARCHITECTURE.md>
- [O-PTY] <https://github.com/stablyai/orca/blob/main/native/orca-terminal-host/README.md>

Deska:

- [D-LLMS] <https://deska.dev/llms.txt>
- [D-DL] <https://deska.dev/download>
- [D-PRICING] <https://deska.dev/pricing>
- [D-TERMS] <https://deska.dev/terms>
- [D-START] <https://deska.dev/docs/getting-started>
- [D-UPD] <https://deska.dev/docs/updates>
- [D-NEW] <https://deska.dev/docs/whats-new>
- [D-PAR] <https://deska.dev/parallel-tasks>
- [D-TASKS] <https://deska.dev/tasks>
- [D-APPR] <https://deska.dev/approvals>
- [D-INBOX] <https://deska.dev/inbox>
- [D-SC] <https://deska.dev/source-control>
- [D-GIT] <https://deska.dev/docs/code-git-files>
- [D-ISSUES] <https://deska.dev/issues>
- [D-AUTO] <https://deska.dev/automations>
- [D-USAGE] <https://deska.dev/usage>
- [D-ACC] <https://deska.dev/agent-accounts>
- [D-DEX] <https://deska.dev/dex-agents>
- [D-BROWSER] <https://deska.dev/browser>
- [D-TERM] <https://deska.dev/terminal>
- [D-EDITOR] <https://deska.dev/editor>
- [D-CANVAS] <https://deska.dev/canvas>
- [D-COMP] <https://deska.dev/computers>
- [D-SHARE] <https://deska.dev/sharing>
- [D-MOBILE] <https://deska.dev/mobile>
- [D-STORE] <https://deska.dev/docs/store>
- [D-THREADS] <https://deska.dev/docs/agent-threads>
- [D-LOCAL] <https://deska.dev/local-first>
- [D-PRIV] <https://deska.dev/docs/privacy>
- [D-TERMS-DOC] <https://deska.dev/docs/terminals>
- [D-TROUBLE] <https://deska.dev/docs/troubleshooting>
- [D-CODING] <https://deska.dev/docs/coding-agents>
- [D-REL] <https://github.com/0xPasho/deska-releases> (repository contents, releases v2.10.0 and v2.11.0, and the files `latest.yml`, `latest-linux.yml` and `update-policy.json` of v2.11.0)
- [D-GH] <https://github.com/0xPasho> (account and repository list through the GitHub API)

ghostdev: `README.md`, `CHANGELOG.md`, `docs/workspaces.md`, `docs/crews.md`, `docs/checks-and-history.md`, `docs/harness.md`, `docs/agent-cli.md`, `server/lib/agents.js`, and the file lists of `web/js/` and `server/modules/`.
