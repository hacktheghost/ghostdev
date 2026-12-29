# Competitive matrix: ghostdev v3 vs Orca vs Deska

Research date: 2026-12-28. Every competitor page cited here was fetched and read on that date. ghostdev claims come from this repository at commit `ccdbf0f`.

**Question:** which functions do Orca and Deska have that ghostdev 3.x lacks, and where is ghostdev ahead? The answer feeds the 3.x roadmap, including a Windows desktop app.

## Short answer

- **Orca** is confirmed as the open-source (MIT) desktop "agent IDE" from Stably, repository `stablyai/orca`. Confidence: high.
- **Deska** is identified as the product at <https://deska.dev>, a proprietary desktop "agentic development environment on an infinite canvas". It was the only product of that name found, and it matches the brief (desktop app, coding agents, worktrees). The product owner confirmed on 2026-12-28 that this is the product meant. Its site links no source repository and its terms are proprietary, so it is a reference for features, not for code.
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
| Version seen | Desktop 2.12.0 in the release notes | [D-NEW] |

Conflict between Deska's own pages: the download and mobile pages say iOS is "Soon" ([D-DL], [D-MOBILE]); the docs index says the mobile app is "available, as an iOS beta on TestFlight and an Android APK" ([D-LLMS]).

Other candidates for "Deska" that a search returned and were rejected: "Desk" (a macOS-only MIT workspace listed at <https://www.everydev.ai/tools/desk>, a different name and no Windows build) and Anthropic's Claude Code desktop app (a different name). Neither page was opened beyond the search result.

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
| Several accounts of one agent | no | yes (account switching, Codex hot-swap) [O-README] | yes [D-ACC] |
| Sessions survive closing the app | yes (tmux; closing a tab only detaches) | yes (a daemon owns the terminals) [O-RESTORE] | yes (background work with every window closed) [D-AUTO] |
| Sessions or conversations survive a reboot | no (`README.md:150`) | partial: layout, scrollback and chat state are restored [O-RESTORE], [O-CHAT] | partial: agent CLIs resume their conversation [D-TERM] |
| Idle agents put to sleep and resumed | no | partial (experimental, off by default) [O-HIB] | unknown |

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
| Image diffs | no | yes [O-DIFF] | partial (compare two versions of a picture) [D-THREADS] |
| Issue trackers (browse, create, start a workspace from an issue) | no | yes: GitHub, Linear, Jira, GitLab [O-README], [O-WT] | yes: GitHub, GitLab, Linear, Jira [D-ISSUES] |

### Orchestration

| Feature | ghostdev v3 | Orca | Deska |
|---|---|---|---|
| Same prompt to several agents (fan-out) | yes, 2 to 8 variants in one action | partial: a manual recipe (three worktrees, send the prompt to each) [O-PAR] | partial: "Start & new" opens the next draft on the same agent and model [D-PAR] |
| Compare results side by side and pick one | yes | partial: inspect each diff by hand [O-PAR] | unknown |
| Task board with dependencies and human approval | yes | partial: workspace card statuses; tasks with dependencies and decision gates in experimental orchestration, whose panel is "temporarily unavailable" [O-CKPT], [O-ORCH] | partial: inbox bands; "Dex Tickets" shared board on team seats [D-INBOX], [D-PRICING] |
| Teams of agents with roles and delegation | yes (crews: lead, members, 96 roles, 9 templates, limits) | partial: coordinator and workers (experimental); bots and group chats [O-ORCH], [O-BOTS] | yes: "Dex's agents" with name, role and model, packs by trade [D-DEX] |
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
| Embedded browser per workspace | no (preview opens in a new browser window through a proxy) | yes (Chromium pane with devtools) [O-BROWSER] | yes [D-BROWSER] |
| Pick a page element and send it to the agent | no | yes (Design Mode) [O-README] | yes [D-BROWSER] |
| Agents drive a browser or desktop apps | no | yes (browser automation, computer use in beta, mobile emulator) [O-CLI], [O-CU], [O-README] | yes (browser panel with imported sign-ins) [D-BROWSER] |
| Preview of a dev server | yes (proxy, off by default) | yes (embedded browser) [O-BROWSER] | yes (browser panel; a tunnel from the phone) [D-TERM], [D-MOBILE] |
| Voice dictation | no | yes [O-README] | yes (metered: 10 or 500 minutes a month) [D-PRICING] |
| Plugins or marketplace | no | yes (1,728 plugins listed) [O-PLUG] | yes (skills, MCP servers, community panels, themes) [D-STORE] |
| Database panel | no | unknown | yes (PostgreSQL, MySQL, SQLite) [D-CANVAS] |
| Shared pages made by agents (artifacts) | no | partial (the CLI can "share HTML/Markdown artifacts") [O-CLI] | yes (versions, comments, publish by link) [D-LLMS] |
| Host statistics (CPU, memory, disk) | yes (also Proxmox) | unknown | unknown |
| Interface languages | yes: English, Spanish, Portuguese, French | partial: a language setting exists; the list was not read [O-SET] | partial: site and docs in English and Spanish; the app's language list was not read [D-LLMS] |

### Platforms, distribution and access

| Feature | ghostdev v3 | Orca | Deska |
|---|---|---|---|
| Windows desktop app | no (`README.md:67`: "There is no desktop app") | yes (x64 and ARM64 installers, signed) [O-DL], [O-README] | yes (x64, ZIP with installer; SmartScreen may warn) [D-START] |
| macOS desktop app | no | yes (signed and notarized) [O-INSTALL] | yes (notarized) [D-START] |
| Linux desktop app | no | yes (AppImage, `.deb`, `.rpm`) [O-INSTALL] | yes (AppImage, `.deb`) [D-DL] |
| Auto-update | no (`git pull` and the installer) | yes (three modes) [O-INSTALL] | yes (download on click, install on quit) [D-UPD] |
| Updates for the agent CLIs | no | yes [O-INSTALL] | yes (Update Center) [D-UPD] |
| Use from a browser | yes (it is a web app) | partial (a "paired web client" comes with the desktop app) [O-RS], [O-WAYS] | yes (`app.deska.dev`, paid plan to open a computer) [D-MOBILE] |
| Installable PWA | yes | unknown | unknown |
| Native mobile app | no (PWA, phone layout with key bar; real phones not tested) | yes (iOS and Android, beta) [O-MOBILE] | partial (Android APK; iOS status conflicts, see above) [D-DL] |
| Push to the phone | partial (through the Telegram bridge) | yes [O-MOBILE] | yes (paid plan) [D-MOBILE] |
| Reach the machine without opening ports | no (needs a VPN or an authenticating reverse proxy) | yes (relay with outbound connections, or LAN and Tailscale) [O-MOBILE], [O-RS] | yes (encrypted relay) [D-MOBILE] |
| Several machines in one interface | no | yes (SSH targets, Remote Orca Servers, a cloud VM per workspace on your own cloud account, WSL hosts) [O-WAYS], [O-WSL] | yes (linked computers, including WSL; Deska Cloud) [D-COMP] |
| Hosted compute sold by the vendor | no | no ("Orca does not sell managed VPS hosting") [O-WAYS] | yes ($29 a month) [D-PRICING] |
| Headless server mode | yes (the only mode) | yes (`orca serve`, beta) [O-RS] | unknown |
| Docker image | partial (present, not built or tested for 3.0; `README.md:14`) | unknown | unknown |
| Authentication built in | no (optional basic auth; `README.md:28`) | yes (pairing links; optional sign-in) [O-RS], [O-MDM] | yes (account required) [D-START] |
| Sharing with other people, with roles | no | partial (bots have "Who can ask" settings; team servers) [O-BOTSEC], [O-WAYS] | yes (Editor and Viewer) [D-SHARE] |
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
| 6 | **Push and remote access without setup**: native mobile apps, push, a relay that needs no open port | [O-MOBILE], [D-MOBILE] | Answering an agent from a phone works out of the box. A first step for ghostdev is Web Push in the PWA | M (Web Push), L (relay or native app) | frontend, backend |
| 7 | **Sessions that survive a reboot**: restore layout and resume each agent's conversation | [O-RESTORE], [D-TERM]; `README.md:150`. ghostdev already stores `resumeArgs` per agent (`server/lib/agents.js`) | Nothing is lost on a restart of the host or container | M | backend |
| 8 | **Embedded browser with element picker**, and browser tools for agents | [O-BROWSER], [O-README], [D-BROWSER] | Front-end work: point at an element, the agent gets selector and HTML; agents verify their own UI changes | L | frontend, desktop |
| 9 | **Several machines**: SSH targets, paired servers, WSL hosts, a VM per workspace | [O-WAYS], [O-WSL], [D-COMP] | One interface for a laptop, a server and a cloud machine | L | backend |
| 10 | **Built-in authentication and sharing with roles** | [O-RS], [D-SHARE]; `README.md:28` | Safe use beyond localhost without a reverse proxy; inviting a reviewer | M | backend |
| 11 | **Connectors and triggers**: Slack, Discord, GitHub and Linear mentions; automations started by a webhook, a pull request or a failed check | [O-CONN], [O-README] | Agents are reached from the team's chat; automations react to the repository | M | backend |
| 12 | **Code editor and merge tools**: Monaco, project search and replace, three-way conflict view, image diff | [O-DIFF], [O-README], [D-EDITOR] | Small fixes and conflicts are handled without another editor | M | frontend |
| 13 | **Voice dictation** | [O-README], [D-PRICING] | Faster prompts, mostly on a phone | S to M | frontend |
| 14 | **Plugins or a marketplace** (themes, panels, skills, MCP servers) | [O-PLUG], [D-STORE] | Community extensions; installing skills and MCP servers in a click fits the harness manager | L | frontend, backend |
| 15 | **Updates for the agent CLIs** and installing an agent during onboarding | [O-INSTALL], [D-UPD], [D-START] | Less setup; state rules stay in step with the agent version | S to M | backend |
| 16 | **Artifacts**: pages and documents made by agents, with versions and a share link | [D-LLMS], [O-CLI] | Results for people who do not read diffs | M | backend, frontend |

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

- **Every Deska claim rests on Deska's own site.** No independent review, user report or binary was examined. Orca claims rest on its README, its docs and the GitHub API; the app was not installed or run.
- **Deska Windows code signing.** The SmartScreen warning suggests an unsigned or low-reputation installer, but the site does not say. Check by downloading the ZIP and inspecting the signature of `Deska-Setup.exe`.
- **Deska's desktop framework** (Electron, Tauri or other) and **Orca's updater library**. Orca's release has `latest.yml` and `.blockmap` files, which is how electron-updater publishes; this is an inference.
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

ghostdev: `README.md`, `CHANGELOG.md`, `docs/workspaces.md`, `docs/crews.md`, `docs/checks-and-history.md`, `docs/harness.md`, `docs/agent-cli.md`, `server/lib/agents.js`, and the file lists of `web/js/` and `server/modules/`.
