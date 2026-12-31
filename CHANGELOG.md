# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [3.0.0] - 2026-12-28 (unreleased)

ghostdev becomes a workspace for several coding agents. See [docs/upgrading-v2-to-v3.md](docs/upgrading-v2-to-v3.md) before upgrading. [docs/status.md](docs/status.md) says what of each feature was tried and what was not. Real phones, Safari and Firefox have not been tested, and the Docker image has not been built.

### Added

- An agent without a workspace: the **+** of **Sessions**, the start page and the command palette start Claude Code, DeepSeek or any other agent in a folder, with its mode, model, provider and caps, listed under Sessions with its state. `ghostdev agent start <id>` does it in a terminal that is open already ([workspaces.md](docs/workspaces.md#an-agent-without-a-workspace)).
- Agents are installed by ghostdev itself: one confirmation that says what is downloaded, from whom and where it goes, then the steps with their progress, the exact commands and checksums under Details, a Cancel that leaves nothing behind, and at the end the version and the sign-in, or the cause of the failure with a way out. No terminal and no administrator. It then keeps them up to date once a day, never in the middle of an agent's turn, keeps the version before and goes back by itself when a new one does not start; with "Update now", "Skip this version", "Go back", a pause for all and a history. On Windows the same for PowerShell 7 and Git, on the setup page too. From a terminal: `ghostdev agents`. Tested with stand-ins; no real package was installed ([docs/software.md](docs/software.md)).
- PowerShell 7 is found on Windows also when it came from winget or the Microsoft Store, and shown with its version and as the recommended shell.
- Agents propose crews and companies: "put together a team for this project" ends in a proposal you read, change and accept, with a first mission if you like, or decline with a note. What it asks for beyond its own permissions is shown and not granted. **Design a crew for this project** starts that request ([docs/crews.md](docs/crews.md#a-crew-proposed-by-an-agent)).
- Crews from the agent files of Claude Code, Codex, Qwen Code, Antigravity, Gemini CLI, Copilot, opencode and Kiro, which say when their files changed, and any crew written back as Claude Code agents.
- Agents are told what ghostdev lets them do, without you explaining it: one catalogue makes the help, the skill, `ghostdev capabilities`, native MCP tools and **Settings > What agents can do**. How much each CLI gets differs, and is written down ([docs/agent-cli.md](docs/agent-cli.md#what-each-agent-knows-from-the-start)). Not yet tried with the real CLIs.
- About ghostdev, in Settings and in the command palette: versions, publisher, what is new, the licences of everything ghostdev carries, and **Report a problem**, which prepares a text without projects, paths or settings and sends nothing. Who publishes ghostdev is one file ([docs/publisher.md](docs/publisher.md)). With a security policy, a support page, a list of [everything that leaves the machine](docs/legal/data-flows.md) and drafts of terms and privacy, which are not in force.
- Companies of agents: crews as departments with standing objectives, and a chief that plans what each does next on the rhythm you set. It proposes and you approve, or it acts within limits. Caps on missions and agents, ceilings per AI service read from the usage meters and provider caps, quiet hours, pause, and a switch that stops everything; without a usage reading it waits. Three templates, a page with chart, objectives, plan, budget and cycles, a report per cycle and a weekly one, and `ghostdev company`. Paused until you start it. Tested with stand-in agents only ([docs/companies.md](docs/companies.md)).
- Model providers: DeepSeek, Kimi, Z.ai, OpenRouter, Ollama, LM Studio or any address compatible with Anthropic or OpenAI, added in three steps in **Settings > Model providers** and then an agent like the others, driven by Claude Code or Qwen Code in a folder apart from your own account. With the balance the provider reports, tokens and cost counted by ghostdev, a daily and a monthly cap that stops new sessions, low-balance notices, a chart, CSV and `ghostdev providers`. Tested against a stand-in only, never against a real provider ([docs/providers.md](docs/providers.md)).
- Agents of a model provider do not use Claude Code's auto mode, which needs a Claude model and stops working elsewhere on February 16, 2027: their "edit without asking" is accept edits, and the interface says so ([providers.md](docs/providers.md#permission-modes)).
- A notice that stops an agent's CLI until a key is pressed shows as a session that needs you, with its words. In crews, companies and automations on a provider, ghostdev passes the ones it knows and tells you; every other one waits ([providers.md](docs/providers.md#notices-that-stop-the-cli)).
- MCP hub: MCP servers written down once in Settings reach the sessions of the projects you choose, whatever the agent. A tool that changes something waits for your yes ([mcp-hub.md](docs/mcp-hub.md)).
- Resource guard: ghostdev measures memory, load, swap, pressure and disk, starts nothing new that does not fit (with "Start anyway"), tells crew leads, gives way to what you type, and in an emergency pauses missions and freezes agents until there is room, without losing work. `ghostdev run-heavy` gives builds, test suites and browsers of all agents one turn at a time. A Machine panel, its level in the top bar, incidents with what was done, and the last readings after a crash. The units ask the kernel to spare the server and the terminals; `install.sh --agent-limits` adds a memory limit per agent. Tested with made-up readings, not under real pressure ([docs/machine-guard.md](docs/machine-guard.md)).
- Desktop application for Linux: `.deb`, `.rpm` and AppImage (x86-64), built in CI, with their own Node and session host, and sessions that outlive the window. Not yet used on a real desktop ([desktop/README.md](desktop/README.md#linux)).
- Windows installer with its own pages in English, Spanish, Portuguese and French: update in place, options for the desktop shortcut, the start with Windows and the `ghostdev` command in PATH, and an uninstaller that asks about your data and never removes worktrees. It is not signed, and says so. Not yet seen on Windows ([desktop/README.md](desktop/README.md#the-windows-installer)).
- First run of the desktop application: one page takes a new user from a folder to a first session, finds or helps to install an agent and Git, and offers the shell, PowerShell on Windows. The start page names its steps, and a failed start says what to try. The window remembers its size and place.
- Linux packages: menu entry in four languages, icons in every size and an AppStream entry.
- The desktop application updates itself: it finds a new version on an update server of ours, downloads and checks it in the background, and installs it when you press **Update and restart**, or when you quit if you choose so, while agents and terminals go on. With what is new, "Later", "Skip this version", stable and preview channels, and a reason and a way out when it fails. Every package needs the signature of a key compiled into the application. The server is a folder that any web server or ghostdev itself can hand out (`GHOSTDEV_UPDATES_DIR`), with a script that fills it, gradual releases and a stop. It waits for a signing key and an address; not yet tried on a real computer ([docs/desktop-updates.md](docs/desktop-updates.md)).
- A newer Windows installer over an older version is one click: settings, shortcuts and running sessions stay. Every desktop build now has the version of its tag; before, all previews were 0.1.0.
- Sessions after a reboot: tabs stay in place as stopped, and each session, or all, can be resumed: agents with their own conversation where the CLI allows it, shells in their last folder. Also when tmux or the session host ends while the server runs. A setting resumes everything at startup, another puts idle Claude Code and Codex agents to sleep; both are off by default (`docs/resume.md`, `GHOSTDEV_RESTORE_SESSIONS=off|ask|auto`, `/sessions/restore`).
- Projects and workspaces: one git worktree and branch per task, with archive, restore and delete, a setup command and `.worktreeinclude`.
- Allowed folders: projects, workspaces and the file explorer can use folders outside `GHOSTDEV_FILES_ROOT`, set with `GHOSTDEV_EXTRA_ROOTS` or allowed in the interface after showing what that grants. Add project explains a refused path and offers to allow the folder, open it without git, or run `git init` ([docs/SECURITY.md](docs/SECURITY.md#allowed-folders)).
- Open folder: look for a folder on the whole machine instead of typing its path, from the sidebar, the command palette or **Browse…** beside every field that takes one. Places, drives on Windows, breadcrumbs, a filter, hidden folders, marks for repositories and projects, all of it from the keyboard and on a phone. The desktop application opens the system's own dialog. Seeing a folder allows nothing: the question that allows it follows ([docs/workspaces.md](docs/workspaces.md#open-a-folder), `GET /roots/browse`).
- Agents: Claude Code, Codex, Gemini CLI, opencode, shell and user-defined command lines. Claude Code sessions report their state, context, cost and usage limits through hooks and a status line wrapper.
- New interface: sidebar, command palette, inbox, split tiles and floating windows, installable as a PWA, optional backgrounds.
- Phones: a finger drag scrolls a terminal by the lines the finger covers and a flick glides, with a button back to the latest output; the key bar is two rows of 44 px keys with repeating arrows and a key for the phone's keyboard; in the chat box Enter is a new line on a touch screen; a phone on its side gets the phone layout; controls are at least 40 px and fields 16 px on touch screens. `scripts/ui-mobile-check.mjs` checks this at phone sizes in desktop Chromium; on a real phone it is not confirmed. See [docs/mobile.md](docs/mobile.md).
- Phones and tablets, second round: with ghostdev's tmux configuration a drag scrolls exactly the lines the finger covers instead of steps of five (an edited `~/.tmux.conf` needs the new block added, see [docs/mobile.md](docs/mobile.md#getting-exact-scrolling-on-an-existing-install)); a long press selects terminal text, with handles and Copy, Select all and Paste; text of the phone's keyboard arrives as it is composed; `Ctrl` and `Alt` on the key bar apply to the phone's keyboard and lock with a double tap; the key bar can be arranged, and ticks where the browser can vibrate; a pending approval is one line on a short screen; a tablet held upright gets the phone layout; closing a sheet does not open the keyboard. `/stats` reports `touchScroll`. Checked in desktop Chromium only, not on a device.
- Preview browser: a tab next to the terminal that shows what a dev server of the workspace answers on a local port, through the preview proxy, with a port list, an address bar, back, forward, reload, phone, tablet and desktop widths, and open in a new tab. `POST /preview/ticket` takes `path` and `embed`; the proxy answers with its own `frame-ancestors`, so only the app can frame a preview. See [docs/workspaces.md](docs/workspaces.md#the-preview-browser).
- Changes panel and diff viewer: stage, unstage and discard by file, hunk and line; commit, push, pull, compare with base, history, pull requests through `gh`, generated commit messages, review notes sent to the agent.
- Pick element in the preview browser: click an element of the previewed page and send its CSS selector, text and a bounded HTML excerpt to the workspace's agent, after a review. The proxy adds the picker script to one page load, only when the mode is turned on (`POST /preview/ticket` takes `pick`); the frame's sandbox and the preview's separate origin are unchanged ([docs/SECURITY.md](docs/SECURITY.md#the-element-picker)).
- Agents that are no longer in use are closed: members and helpers of a crew ten minutes after their work is finished and reported, everybody when a mission ends (the lead after half an hour), with settings per crew. Only the session ends; delegating again, or "Wake", starts them again in the same conversation where the CLI can. `ghostdev crew release` for the lead, "Release" in the mission view, and a "Not in use" list of every idle agent. On a server that already had missions nothing closes by itself for the first hour, and a notice says who would be closed and when, with "Keep" for each crew. Merged workspaces of helpers are archived when a mission finishes. See [docs/crews.md](docs/crews.md#closing-agents-that-are-no-longer-in-use).
- Voice dictation: a microphone button in the chat view's message box and on the on-screen key bar, using the browser's speech recognizer (Web Speech API) where it exists. The text is shown in an editable box and goes to the message box or the terminal only when confirmed; the language follows the interface or a selector. No audio reaches ghostdev's server; some browsers send it to their own speech service ([docs/dictation.md](docs/dictation.md)).
- Ghost, the assistant: a floating, animated mascot that is always on screen and opens a panel to talk to one agent about all the others, in text or by voice (`Alt`+`J`). Ghost is a session of an installed agent CLI in a home folder of its own, off until the first message, with the `ghostdev assistant` commands (overview, inbox, peek, open, start, kill, archive) and a capability no other session has, enforced by the server (`/agent/assistant/*` answers 403 to any other agent token). Ending a session and archiving a workspace are only requests: the user allows or refuses them in the panel. Voice in and out is the browser's (Web Speech API and `speechSynthesis`): hold to speak and release to send with a moment to undo, or review first; replies read aloud are off by default. ghostdev calls no model and no speech service, and holds no key for either; some browsers send the audio to their own speech service. `GET /assistant`, `POST /assistant/open|restart|stop|settings|confirm`, the `assistant` event. See [docs/assistant.md](docs/assistant.md).
- Search in files with replace: a panel (`Alt`+`Shift`+`F`) that searches text or a regular expression in the files of a workspace that git does not ignore, groups the results by file, opens a result at its line, and replaces after a preview of every change and a confirmation (`POST /git/search`, `POST /git/replace`). A three-way view of merge conflicts, with base, ours and theirs per conflict, a choice of ours, theirs or both, and "save and mark resolved" (`GET /git/conflict`, `POST /git/resolve`). Image diffs side by side or with a before/after slider. See [docs/search.md](docs/search.md).
- AI accounts: who each agent CLI is signed in as, and sign-in and sign-out through the CLI's own command in a visible terminal, with its address and code offered as a link and a copy button; several accounts for Claude Code, Codex, Qwen Code and Pi; API keys that are stored write-only. Qwen Code has no status command, so it reports the sign-in saved for its chosen account type from its settings and sign-in file (never their contents) instead of always "unknown". See [docs/accounts.md](docs/accounts.md).
- Installing agent CLIs where the plain command fails: ghostdev looks at the machine first (Node version, npm's folder, reachable hosts, missing programs, other copies) and picks a way that needs neither root nor a change to the system: the vendor's installer, an npm folder of its own, or a private Node it downloads and verifies after you accept. Afterwards a card says whether the CLI starts, or why not and what to do. An agent that is installed and cannot start is shown as such, with **Repair**. See [docs/agent-updates.md](docs/agent-updates.md).
- Usage limits: every limit of Claude, Codex and Antigravity in one panel per service, with a pace warning; the limit of a single model (such as Fable) is shown once a session reaches it, and the dialogs that start agents warn about that model (`services` in `GET /usage`).
- Qwen Code's weekly limit in the top bar, its panel, the launch warning and the lists of models, read from the CLI's own `/usage` screen, which ghostdev opens for a few seconds in a hidden terminal; no model is called. The row says when it was read. Requests and tokens counted from the local log stay below it, labelled as counted. `GHOSTDEV_QWEN_USAGE=log` keeps the CLI from being started. See [docs/accounts.md](docs/accounts.md#limits).
- Agent browser: a real browser per workspace (the machine's own Chromium, Chrome or Edge) that agents drive with `ghostdev browser` (open, snapshot with references, click, type, wait, screenshot, console, network), shown live in a Browser panel that says who is driving and lets the user take over with mouse, touch and keyboard. Every connection of a page goes through a proxy that refuses ghostdev itself, private networks and hosts not on an editable list. See [docs/agent-browser.md](docs/agent-browser.md).
- Database panel: the tables, rows, columns and indexes of SQLite, PostgreSQL, MySQL and MariaDB databases, a statement with its result, CSV export and "Send to agent". A connection reads only, enforced by the database, until writes are allowed on it; passwords stay on the server and are never returned. Agents use `ghostdev db list`, `schema` and `query`. No package was added; what the server lacks (Node 22.16 or `sqlite3` for SQLite, the client for MySQL) is not offered. See [docs/database-panel.md](docs/database-panel.md).
- Files for agents: drop, paste or pick files and folders of any kind on a terminal, the chat box, a workspace in the sidebar, the file explorer or Ghost, with progress, cancel and resuming after a lost connection; they are kept in `.ghostdev/inbox`, out of git, and their paths go into the agent's input. Agents ask with `ghostdev files request` and the user answers on a card; `ghostdev files offer` hands files to the user. Pasted images go to the inbox too, instead of `.ghostdev/pastes`. The key bar has an attach key in the place of `|`, which Edit key bar can bring back. See [docs/files-drop.md](docs/files-drop.md). On Windows a path typed at a shell is quoted the way that shell (PowerShell, `cmd.exe` or Git Bash) reads it.
- Artifacts: agents publish pages and documents for the user with `ghostdev artifact publish` (HTML, Markdown, text, pictures, a folder with `index.html`). An Artifacts panel shows them with their versions, download, and comments the agent can read. Pages run in an origin of their own and cannot reach ghostdev or other sites. Read-only share links, with an expiry and revocable, are off until turned on; `GHOSTDEV_ARTIFACT_LINKS=off` forbids them. With nginx, run the installer again. See [docs/artifacts.md](docs/artifacts.md).
- Plugins for more agents: skills and MCP servers can also go to Codex, Antigravity CLI, Gemini CLI, Qwen Code, Pi and Kiro CLI, each in its own file and format; the confirmation shows the file and the text for each agent (`ghostdev plugins enable --agent`). See [docs/plugins.md](docs/plugins.md#agents).
- Image diffs: SVG files as pictures or as text, and a reason where an image is too large or damaged. See [docs/search.md](docs/search.md#image-diffs).
- A dropped file whose path contains `%NAME%` reaches a program behind `cmd.exe` with that path, also when a variable of that name is set. See [docs/files-drop.md](docs/files-drop.md).
- A terminal that connects or reconnects no longer takes the keyboard: an open menu stays open, and whoever types elsewhere is not interrupted.
- Show in folder, in the desktop application: a file of the explorer, one given to an agent or one an agent offers, in the system's file manager (`POST /fs/reveal`, `POST /drops/reveal`). See [desktop/README.md](desktop/README.md).
- Files an agent asks for, in Telegram: the bot sends the request (who asks, what for, the kinds accepted, a link with `GHOSTDEV_TELEGRAM_APP_URL`), and a photo, document or album sent as a reply goes to the agent. See [docs/telegram-bridge.md](docs/telegram-bridge.md#notifications).
- Ghost's floating button keeps off the controls: when one is under it, it slides to the nearest free place and comes back, gets smaller, or steps aside; "Ghost" is in the phone's menu too. `scripts/ui-reach-check.mjs` fails when it lies on one.
- Fan-out of one prompt to several agents, comparison and pick.
- Task board with dependencies and human approval, messages between agents and the user, the `ghostdev` command and a Claude Code skill.
- Crews with a role catalogue, templates, missions, delegation, limits and approvals.
- Automations on schedules, intervals, events or by hand, and started from outside: when a check of a pull request fails, a review comment arrives, a pull request is opened or an issue gets a label (polled with `gh`, nothing exposed), or by an incoming webhook with a secret per automation that is shown once (`X-Hub-Signature-256` as GitHub signs, or a token), with size, rate and replay limits. What they bring reaches the prompt marked as untrusted content. See [docs/automation-triggers.md](docs/automation-triggers.md).
- Preview proxy for dev servers on a separate origin (off by default).
- Activity timeline, checks as a definition of done, checkpoints and rewind, harness manager for Claude Code configuration.
- Plugins: a folder with a `ghostdev-plugin.json` that brings a theme, a panel, skills or MCP servers. Installed from a folder, a git address or a small catalog of examples, in Settings or with `ghostdev plugins`; nothing is run on installing, and enabling or updating first shows what the plugin asks for. Panels run in a sandboxed frame with four documented messages. Sites made by an earlier installer need it run again for panels to show. See [docs/plugins.md](docs/plugins.md).
- Server-sent events at `/events`.
- Remote access without opening ports, off by default (`GHOSTDEV_RELAY_URL`): ghostdev keeps an outbound connection to a relay you host (`relay/`, no dependencies), and phones are paired with a one-time QR code in the settings. Traffic is encrypted end to end between phone and computer; terminals and requests survive short cuts. Not yet tested on real phones. See [docs/remote-access.md](docs/remote-access.md).
- Several machines in one interface: add other ghostdev servers with a one-time code (Settings, Machines) and use their workspaces, terminals, chats, changes and notices next to the local ones; a machine that is off stays listed with the reason and holds nothing up. Nothing answers until a machine is added or let in. A machine that is let in has a shell. Existing installs behind nginx: run the installer again, so that the site has `/api/peer/` and `/api/machines/tty`. Tested with two servers on one computer only. See [docs/machines.md](docs/machines.md).
- Machines by SSH: add `user@host[:port]` or a name of `~/.ssh/config` in Settings, Machines, with the checks shown one by one. ghostdev puts a copy of itself in `~/.ghostdev/remote` there, starts it on loopback and reaches it through `ssh -L`, so projects, workspaces, agents, changes and terminals work as with a paired machine; sessions survive a cut. Uses your `ssh`, keys and agent; never asks for a password; an unknown host key has to be accepted. The other machine needs Node.js 20 and tmux. Tested only with a stand-in for `ssh`, not over a real connection. See [docs/machines.md](docs/machines.md#by-ssh).
- Built-in sign-in, off by default (`GHOSTDEV_AUTH=password`): a sign-in page of ghostdev's own, the password kept as a scrypt hash and set with `ghostdev auth set-password` (typed, piped or from a file, never an argument), session cookies that expire and can be ended one by one or all at once, a limit on attempts per address with a growing wait, and nginx asking the server before it serves the terminal. Everything but `/healthz` and the routes with a secret of their own then needs a session; see [docs/SECURITY.md](docs/SECURITY.md#built-in-sign-in). Installer: `--auth password|off`.
- Sharing with other people: the owner invites them with a link that works once (Settings, People, or `ghostdev auth invite`), as Editor or Viewer of chosen projects. A Viewer sees terminals, files and changes and can change nothing, enforced on the server; an Editor has terminals and with them everything the server's user can do. A list of who did what. Terminals of other people do not work with the Windows session host. Existing installs behind nginx: run the installer again, so that the site has `/api/shared/tty`. See [docs/sharing.md](docs/sharing.md).
- Sign-in by an identity proxy in front (Authentik, Authelia, oauth2-proxy), off by default: `GHOSTDEV_AUTH=proxy`, or `install.sh --auth proxy --sso-owner NAME --sso-proxy ADDRESS`. ghostdev takes the user name from a header, only from the proxy's address and with a secret, and applies the same roles, shared projects and shared terminals. The Owner adds people by their name there (`ghostdev auth add`). Read what it relies on first: [docs/reverse-proxy.md](docs/reverse-proxy.md#sign-in-by-the-proxy).
- More for the people a project is shared with: a Viewer reads its artifacts, browses the database connections that only read, and sees its crews and missions; an Editor also comments on artifacts, runs statements, gives files to agents and opens previews. The agent browser stays the Owner's.
- A new password for a person who forgot theirs: a link that works once (Settings, People, or `ghostdev auth reset`). The old one ends at once.
- Installer: `--allow`, `--no-allow`, `--preview-port`, `--preview-origin`, `--no-preview`, `--public-origin`, `--basic-auth-file`, `--telegram-token-file` (and `GHOSTDEV_INSTALL_BASIC_AUTH`, `GHOSTDEV_INSTALL_TELEGRAM_TOKEN`), so that secrets need not be arguments. The basic auth password is stored as SHA-512 crypt, and the ttyd download is checked against digests pinned in `config/ttyd.sha256`.

### Changed

- Each thing in its own place in the sidebar: Workspaces is what you made, Sessions the plain terminals, Missions what crews make and Companies what companies make, each with its count, what needs you (also while closed), its own filter and its own archive. The filter box searches all of them; the command palette, all sessions, the overview and the inbox follow the same rule; a workspace says which mission or company it is part of, one click away. An agent's workspace can be kept among yours. See [docs/workspaces.md](docs/workspaces.md#whose-things-are-where).
- With no tab open there is a start page. ghostdev no longer makes a session called `main` by itself, nor again after you closed it; `ghostdev-ttyd session` without a name is refused.
- The README is shorter and also in Spanish. What it said moved to [docs/using.md](docs/using.md) and [docs/status.md](docs/status.md), and [docs/README.md](docs/README.md) lists every guide in the order a newcomer needs them.
- Settings are a dialog with sections, a search field and a page per section on phones, instead of one long popover. The command palette opens a section or a single setting by name. A module adds a section with one `registerSection` call (`web/js/settings/surface.js`).
- The side panel's tabs have icons and never scroll out of sight: when the names do not fit, the open panel keeps its name, and a menu lists all of them. The order is fixed, and a right click changes it.
- The top bar folds what does not fit, in order: the host's meters, this machine's meters (one trouble indicator for both), the service meters (one button with the limit that will stop you first, and a panel with all), the machine's name. The search field keeps 300 px.
- The command palette groups its actions, and their names start with a verb. See [docs/design/ia-audit.md](docs/design/ia-audit.md).
- The backend moved from `stats/` to `server/` (installed in `/opt/ghostdev-server/`) and keeps state in `~/.ghostdev`.
- An agent that finishes a turn no longer counts as needing you: its notice is `session.finished` with level `info`, and the Telegram bridge announces it only with `GHOSTDEV_TELEGRAM_NOTIFY_FINISHED=true`. Permission requests and questions stay `attention`, failures `error`.
- Node.js 20 or newer is required.
- Tab names starting with `gw-` are reserved for workspace sessions and only attach to existing ones.
- Docker has a second volume for state and publishes a preview port.
- Windows, with the desktop application: a check, a stopped git hook or an MCP server of the hub no longer leaves processes behind. They run in a Job Object through the new `ghostdev-host exec`, and end with it on completion, cancel, time limit and server stop. A server run by Node alone keeps `taskkill`, which misses what a finished program left ([desktop/README.md](desktop/README.md#commands-the-server-runs-on-windows)).

### Fixed

- A tab whose session had ended made it anew when the page was loaded or looked at again.
- An idle agent without hooks could count as busy for four seconds, and its idle time start over, when its screen was read together with others.

### Security

- `ghostdev-stats.service` no longer sets `NoNewPrivileges`, `RestrictSUIDSGID`, `SystemCallArchitectures` or `RestrictAddressFamilies`, so that terminals it starts behave as normal shells. Details in [docs/SECURITY.md](docs/SECURITY.md).
- Agent routes are authenticated by per-session tokens. Browser routes still have no authentication of their own: keep the app behind an authenticating proxy.

## [2.0.0] - 2026-12-28

See [docs/upgrading.md](docs/upgrading.md) before upgrading from 1.x.

### Added

- Ctrl+V pastes from the browser clipboard on Linux and Windows, and a finger drag scrolls the terminal on touch screens (both missing in ttyd when tmux owns the mouse).
- Sessions panel with state, directory, command and time in state.
- Peek view with key buttons and a line input, to answer a session without switching to it.
- Favicon badge, optional browser notification and sound when a background tab needs you.
- Keyboard shortcuts, tab reordering and tab menu.
- Phone key bar and full-screen panels.
- Settings for language, font size, notifications, sound, key bar and hidden files.
- `Shift`+`Enter` for a new line in Claude Code, and tmux copies to the browser clipboard.
- File explorer: filter, sort, hidden files, drag to move, upload progress, image paste, new file, insert path, `cd` here.
- API: session peek, rename and send; file create and move; `/healthz`; `Range` requests.
- Host stats from your own module (`GHOSTDEV_HOST_STATS_MODULE`).
- `GHOSTDEV_MAX_UPLOAD_MB`, `GHOSTDEV_FETCH_URL`, `GHOSTDEV_TTYD_PORT`, `GHOSTDEV_CHECK_ORIGIN`.
- Telegram bridge (added to the repository after 1.0.0): progress messages, formatting, photos and documents, `/sessions`, `/peek`, optional notifications with reply buttons.
- Installer: `--dry-run`, `--uninstall`, `--no-basic-auth`, `--force`, `--root`, backups, checksum verification of ttyd.
- arm64 and amd64 image with a health check.
- Backend and bot tests.

### Changed

- New interface, split into several files, without web fonts or external requests.
- The session state `ended` is now `shell`. A running Claude is found through the process tree, and the screen rules were updated for Claude Code 2.1.358.
- Uploads are streamed with `PUT` and limited to 2048 MB by default.
- The native install keeps settings in `/etc/ghostdev.env`, can be run again to upgrade, and keeps files you edited.
- ttyd is started by one launcher (`config/ghostdev-ttyd`) in Docker and systemd.
- The image is based on `node:24-trixie-slim` and installs Claude Code from Anthropic's apt repository.
- tmux and bash settings in the image are system-wide. `ls` and `ll` are no longer replaced with `eza`.

### Fixed

- The backend no longer blocks while running tmux or reading statistics.
- A clean container stop exits 0, and a crashed bot is restarted.
- Bot: only a missing conversation is retried as a new one; the queue survives restarts; Telegram rate limits and conflicts are handled.

### Security

- A crafted terminal link with a second `?arg=` could append arguments to the tmux command and run commands.
- With basic auth configured, only `/tty` was protected; the file and session API was open.
- The terminal websocket accepted connections from any web origin.
- The file explorer could follow a symlink out of its root.
- User files such as HTML were served with active content types on the app's origin.
- A session could be killed with a `GET` request from any page; state changes now need `POST` or `PUT` and a custom header.
- The Telegram bridge passed the prompt as an argument, so a message starting with `-` could be read as a CLI flag.
- Any member of an allowlisted Telegram group could run commands.
- "Download from URL" now refuses loopback, link-local and the machine's own addresses.
- Service secrets are removed from the environment of terminal sessions, and app files are owned by root.

### Removed

- `GET /kill`.
- The base64 JSON upload.

## [1.0.0] - 2026-06-28

First release.

### Added

- Web terminal with one tmux session per browser tab (ttyd, nginx).
- Per-tab Claude Code state dot and attention count in the page title.
- Drawer to reopen or kill sessions not open in a tab.
- CPU, memory and disk bar, with optional Proxmox host stats.
- File explorer panel confined to a configurable root.
- Interface in English, Spanish, Portuguese and French.
- Docker image and native installer.

[3.0.0]: https://github.com/hacktheghost/ghostdev/compare/0bb8e89...main
[2.0.0]: https://github.com/hacktheghost/ghostdev/commit/0bb8e89
[1.0.0]: https://github.com/hacktheghost/ghostdev/commit/a9f5332
