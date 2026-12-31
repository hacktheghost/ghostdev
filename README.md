# ghostdev

**Terminals and coding agents in one window.** Claude Code, Codex, Gemini CLI and other command-line agents run on your own machine, each task in its own git worktree. You drive them from a browser or a phone, and they keep working when you close it.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/hacktheghost/ghostdev)](https://github.com/hacktheghost/ghostdev/commits/main)

![ghostdev 3.0: workspaces in the sidebar, the diff of a file and the Changes panel](assets/workspace.png)

[Quick start](#quick-start) · [Native install](#native-install) · [Documentation](docs/) · [What is new](CHANGELOG.md) · [Support](docs/SUPPORT.md) · [Security](SECURITY.md)

The screenshots in this file are from 3.0, taken on a demo server that has no terminal host, so none of them shows a terminal ([docs/qa/README.md](docs/qa/README.md)).

## Quick start

Needs Docker with Compose 2.24 or newer and BuildKit (the default in current Docker). The Docker image of 3.0 has not been built or tested yet; the [native install](#native-install) is the path that has been.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
docker compose up -d
```

Open <http://127.0.0.1:7680>, run `claude` in the first tab and log in. The first start builds the image, which takes a few minutes. The login and your files are kept in the `ghostdev-home` volume, ghostdev's own state in `ghostdev-state`.

## Security

This is a remote shell. Anyone who can reach the app can run commands as the ghostdev user.

- It listens on `127.0.0.1` only, both in Docker and in the native install. It has no authentication until you turn one on.
- To use it from another machine, keep it on a VPN, or put it behind a reverse proxy that requires a login and serves HTTPS. `GHOSTDEV_BASIC_AUTH=user:password` adds basic auth over the whole app, and `GHOSTDEV_AUTH=password` ghostdev's own sign-in page with sessions and a limit on attempts ([setup](docs/configuration.md#built-in-sign-in)); over plain HTTP either password travels unencrypted.
- Or reach it from a phone through a relay you host, without opening ports: [docs/remote-access.md](docs/remote-access.md). Off by default.
- Never expose it directly.

Read [docs/SECURITY.md](docs/SECURITY.md) before running agents unattended: approvals inside the app guide the work, they are not security boundaries. Proxy configuration: [docs/reverse-proxy.md](docs/reverse-proxy.md).

## Concepts

| Term | Meaning |
|---|---|
| Project | A git repository inside the files root that you have added |
| Workspace | One task: a git worktree on its own branch. A workspace can also be the project's own checkout or a plain folder |
| Session | A tmux session. A workspace has its own (`gw-<id>-<n>`), running an agent or a shell. Sessions outside workspaces work as in 2.0 |
| Layout | How a workspace's tabs are arranged: split tiles, or floating windows |
| Task | A card on a project's board, with dependencies and an optional human approval |
| Crew | A named team of agents with roles, one of them the lead, that works on a mission by delegating |
| Check | A command that says whether the work is done (tests, lint) |
| Checkpoint | A snapshot of a workspace's files that you can return to |

## Status of the features

"UI + API" means the feature has screens in the app. For the last five rows, the screens were walked once in a browser with a stand-in agent, not with real Claude Code; [docs/qa/ui-smoke-v3.md](docs/qa/ui-smoke-v3.md) says what was run on each and what was not.

| Feature | Status | Documentation |
|---|---|---|
| Projects, workspaces, sessions | UI + API | [workspaces.md](docs/workspaces.md) |
| Tiles and floating windows | UI | [workspaces.md](docs/workspaces.md#layouts) |
| Changes panel and diff viewer | UI + API | [workspaces.md](docs/workspaces.md#changes-and-diffs) |
| Fan-out, compare, pick | UI + API | [workspaces.md](docs/workspaces.md#fan-out-compare-pick) |
| Continue with another agent, reviews between agents, models | UI + API | [handoff.md](docs/handoff.md) |
| Task board, agent messages | UI + API, agent CLI | [workspaces.md](docs/workspaces.md#task-board) |
| Files for agents: drop, paste or pick them anywhere; agents can ask for them | UI + API, agent CLI. Seen working with a stand-in agent and desktop Chromium. Not run: real phones, the Windows app | [files-drop.md](docs/files-drop.md) |
| Artifacts: pages and documents agents publish, with versions, comments and share links (off by default) | UI + API, agent CLI. Seen working with a stand-in agent and desktop Chromium. Not run: real agents, phones, nginx with the new rules | [artifacts.md](docs/artifacts.md) |
| Automations | UI + API | [workspaces.md](docs/workspaces.md#automations), [automation-triggers.md](docs/automation-triggers.md) |
| Preview of dev servers, with an element picker that sends a selector and HTML excerpt to the agent | UI + API, off by default | [workspaces.md](docs/workspaces.md#preview) |
| Agent browser: a real browser per workspace that agents drive with `ghostdev browser`, shown live in the workspace, with take-over by mouse, touch and keyboard | UI + API, agent CLI. Needs Chromium, Chrome or Edge on the server. Seen working on Linux with Chromium. Not run: a real agent, a real phone, Windows, macOS | [agent-browser.md](docs/agent-browser.md) |
| Database panel: tables, rows, structure, statements and CSV of SQLite, PostgreSQL, MySQL and MariaDB, read only until you allow writes; `ghostdev db` for agents | UI + API, agent CLI. SQLite needs Node 22.16 or `sqlite3` on the server, MySQL its client. Seen working with real SQLite and PostgreSQL 17. Not run: a real MySQL or MariaDB, a real agent, Windows | [database-panel.md](docs/database-panel.md) |
| File panel, peek, inbox, PWA, backgrounds | UI | [file-explorer.md](docs/file-explorer.md), [workspaces.md](docs/workspaces.md) |
| Chat view of a session (Claude Code) | UI + API. Seen working with a synthetic transcript: steps, edits, requests, message box, usage, live updates, paging. Not run: a real Claude Code session, so answering its dialogs | [chat.md](docs/chat.md) |
| Voice dictation of prompts | UI only, in browsers with the Web Speech API. The browser recognizes the speech and may send the audio to its vendor; ghostdev's server receives none. Seen working with a stand-in recognizer. Not run: real recognition in any browser | [dictation.md](docs/dictation.md) |
| Ghost, the assistant: one agent that sees every workspace, as an animated floating mascot with a panel, quick questions and voice | UI + API, agent CLI. A session of an installed agent with a capability of its own; no model is called by ghostdev and there is no API key. Ending a session or archiving a workspace needs the user's yes. Seen working with a stand-in agent and a stand-in recognizer: the conversation in the panel, every pose, the badge, voice with undo, reduced motion. Not run: a real agent, a real microphone, a real phone | [assistant.md](docs/assistant.md) |
| Remote access from a phone through your own relay, paired by QR code, encrypted end to end | UI + API, off by default. Seen working with desktop Chromium as the phone and a relay on the same machine. Not run: real phones, a relay on a public server | [remote-access.md](docs/remote-access.md) |
| Several machines: other ghostdev servers, or machines you reach by SSH, in the same sidebar, with their terminals | UI + API, off until one is added. Seen working with two servers on one computer and desktop Chromium: pairing, terminals, chat, a cut and the return, removal. By SSH, only with a stand-in for `ssh`. Not run: two real computers, real SSH, a login proxy, Docker | [machines.md](docs/machines.md) |
| Sharing with other people as Editor or Viewer of chosen projects; an Editor has the server user's shell | UI + API, `ghostdev auth`, with the built-in sign-in or that of an identity proxy in front ([reverse-proxy.md](docs/reverse-proxy.md#sign-in-by-the-proxy)). Seen working on Linux with desktop Chromium and a real nginx: invitations, a new password, roles, a stand-in identity proxy, forged headers refused, a Viewer's real terminal staying read-only. Not run: a real identity provider, nginx-proxy-manager, Docker, real phones. No shared terminals with the Windows session host | [sharing.md](docs/sharing.md) |
| Crews | UI + API, agent CLI. Seen working: crew from a template, editing, assigning a mission, the mission view. Not run: approvals, helpers, stopping, review | [crews.md](docs/crews.md) |
| Companies of agents: crews with standing objectives and a chief that plans on a rhythm, within a budget | UI + API, CLI. Seen working with stand-in agents in desktop Chromium, also at phone size: set up from a template, plan, approval, missions, report, a usage brake, pause, stop everything. Not run: real agents, real usage readings, Telegram, a real phone | [companies.md](docs/companies.md) |
| Installing and updating agents, PowerShell 7 and Git | UI + API, `ghostdev agents`. Tested on Linux with stand-ins for npm and the vendors; no real package installed, nor tried on Windows or macOS | [software.md](docs/software.md) |
| Resource guard | UI + API, agent CLI. Tested with made-up readings and stand-in agents; never under real memory pressure, nor on Windows or Docker | [machine-guard.md](docs/machine-guard.md) |
| Checks (definition of done) | UI + API, agent CLI. Seen working: define, run, output, history. Not run: automatic triggers, the task gate | [checks-and-history.md](docs/checks-and-history.md#checks) |
| Checkpoints and rewind | UI + API. Seen working: save, compare, restore all, undo. Not run: restoring some files, the secrets option | [checks-and-history.md](docs/checks-and-history.md#checkpoints) |
| Activity timeline | UI + API. Seen working: a workspace's activity and the project overview | [checks-and-history.md](docs/checks-and-history.md#timeline) |
| Harness manager (Claude Code configuration) | UI + API. Seen working: project memory, permission rules, history. Not run: skills, subagents, commands, hooks, MCP servers, trash | [harness.md](docs/harness.md) |
| Plugins: themes, panels in a closed frame, skills and MCP servers, from a folder, a git address or a small catalog | UI + API, CLI. Seen working with desktop Chromium: theme, note panel, a hostile test panel kept in its frame, a skill and an MCP entry written to a project, update and removal. Not run: a real Claude Code session using an installed skill or MCP server, a remote git host, Windows, Safari, Firefox | [plugins.md](docs/plugins.md) |

Not tested: real phones and tablets (only narrow browser windows), Safari, Firefox, and building the Docker image. A desktop application for Windows and Linux is being built and is not released; its builds are an unsigned preview: [desktop/README.md](desktop/README.md) says what works.

## What you get

- One git worktree and branch per task, so agents do not overwrite each other. A project can have a setup command for new worktrees, and a `.worktreeinclude` file lists ignored files (such as `.env`) to copy into them.
- Agents: Claude Code, Codex, Gemini CLI, opencode, GitHub Copilot CLI, Qwen Code, Kiro CLI, Pi, Antigravity CLI and a plain shell when their command is installed, plus your own command lines.
- A state per session: working, waiting for you, asking for permission, finished, failed. For Claude Code sessions that ghostdev starts it comes from Claude Code hooks; otherwise it is inferred. [docs/claude-status.md](docs/claude-status.md)
- Source control for each workspace: stage, unstage and discard by file, hunk or line, commit, push, pull, compare with the base branch, history, pull requests through `gh`.
- The same prompt sent to 2 to 8 agents, compared side by side.
- A task board and messages between agents, and between agents and you, through the [`ghostdev` command](docs/agent-cli.md).
- An inbox, a title count, a marked favicon and optional browser notifications and sound.
- A file panel: browse, upload, download, fetch from a URL, rename, move, delete, and edit text files.
- CPU, memory and disk in the top bar, optionally also for a Proxmox host or your own source. [docs/host-stats.md](docs/host-stats.md)
- An optional Telegram bot that runs Claude Code and can tell you when a session is waiting. [docs/telegram-bridge.md](docs/telegram-bridge.md)
- Interface in English, Spanish, Portuguese and French.

| | |
|---|---|
| ![Crew templates with their role portraits](assets/crews.png) | ![Command palette over a diff](assets/palette.png) |
| ![File panel with the text editor](assets/files.png) | <img src="assets/mobile.png" alt="Phone view: the workspace list and the key bar" width="260"> |

## Native install

For a Linux host with systemd and apt, dnf or pacman. It installs ttyd, nginx, tmux, git and the ghostdev server as services. It needs Node.js 20 or newer in `/usr/local/bin` or `/usr/bin` (or the user's `~/.local/bin`), and it does not install Claude Code or other agents: install those for the user who will own the sessions.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
sudo ./install/install.sh --user youruser --label devbox
```

Add `--dry-run` to see what it would change. `./install/install.sh --help` lists all options. Settings are in `/etc/ghostdev.env`; run the installer again after editing it. Give secrets from a file (`--basic-auth-file`, `--telegram-token-file`) or from the installer's environment (`GHOSTDEV_INSTALL_BASIC_AUTH`, `GHOSTDEV_INSTALL_TELEGRAM_TOKEN`) rather than as arguments, which other users of the machine can read in the process list.

Upgrade: `git pull`, then `sudo ./install/install.sh`. Options you passed before are remembered.

Uninstall: `sudo ./install/install.sh --uninstall`. Settings files, your dotfiles, the state directory, the ttyd binary, installed packages and backups are kept.

Coming from 2.0? Read [docs/upgrading-v2-to-v3.md](docs/upgrading-v2-to-v3.md). Coming from 1.x, read [docs/upgrading.md](docs/upgrading.md) as well.

## Configuration

Docker reads `.env` next to `docker-compose.yml`; the native install reads `/etc/ghostdev.env`. Every variable and installer option is in [docs/configuration.md](docs/configuration.md). The common ones:

| Variable | Default | Effect |
|---|---|---|
| `GHOSTDEV_HOST_ADDR` | `127.0.0.1` | Docker: host address to publish on |
| `GHOSTDEV_HOST_PORT` | `7680` | Docker: host port |
| `GHOSTDEV_NODE_LABEL` | hostname | Name in the top bar |
| `GHOSTDEV_BASIC_AUTH` | none | `user:password` over the whole app |
| `GHOSTDEV_FILES_ROOT` | user's home | Directory projects and the file panel are confined to |
| `GHOSTDEV_EXTRA_ROOTS` | none | More folders they may use; also in Settings > Files > Allowed folders |
| `GHOSTDEV_FILES_READONLY` | `false` | File panel and harness manager without writes |
| `GHOSTDEV_SHOW_PUBLIC_IP` | `true` | Look up the public IP at api.ipify.org |

To build the image without Claude Code: `docker compose build --build-arg INSTALL_CLAUDE=false`. Other build arguments are `CLAUDE_CHANNEL` (`latest` or `stable`), `TTYD_VERSION` and `NODE_IMAGE`.

## Using it

Add a project (a git repository under the files root), then create a workspace: name, base branch, agent, permission mode and an optional first prompt. `Ctrl`/`Cmd`+`K` opens the command palette, which finds workspaces, sessions and actions. Closing a tab only detaches.

| Shortcut | Action |
|---|---|
| `Ctrl`/`Cmd`+`K`, `Alt`+`K` | Command palette |
| `Alt`+`1`…`9`, `Alt`+`[`, `Alt`+`]` | Go to tab, previous, next |
| `Alt`+`N`, `Alt`+`W` | New terminal, close tab |
| `Alt`+`Shift`+`N` | New workspace |
| `Alt`+`\`, `Alt`+`-` | Split right, split down |
| `Alt`+arrows | Focus the pane in that direction |
| `Alt`+`Z` | Maximize or restore the pane |
| `Alt`+`C` | Chat or terminal of the session (agents with a chat view) |
| `Alt`+`B`, `Alt`+`E`, `Alt`+`G` | Sidebar, file panel, changes panel |
| `Alt`+`Shift`+`F` | Search in the files of the workspace |
| `Alt`+`A` | Peek at the next session waiting for you |
| `Alt`+`Shift`+`W` | Tiles or windows |
| `Ctrl`+`Alt`+arrows | Snap the window |
| ``Alt`+` `` , ``Alt`+`Shift`+` `` | Next, previous window |
| `Alt`+`Shift`+`D` / `C` / `G` | Show desktop, cascade, grid |
| `Alt`+`Shift`+`X` / `M` | Close window, window menu |
| `Shift`+`Enter` | New line in Claude Code |
| `Ctrl`+`V` | Paste from the browser clipboard (`Cmd`+`V` on macOS; `Ctrl`+`Shift`+`V` also works) |
| `Ctrl`/`Cmd`+`S` | Save in the file editor |

Selecting text: tmux handles the mouse, and what you drag over is copied by tmux. Hold `Shift` while dragging (`Option` on macOS) to use the browser's own selection. Browser notifications, clipboard access and installing the app need HTTPS or `localhost`.

On narrow screens the panes collapse into one group of tabs. A finger drag scrolls the terminal and a flick keeps it going, and a key bar provides Esc, Tab, Shift-Tab, a sticky Ctrl, arrows, Ctrl-C, `/`, `-`, `|`, Enter, paste, dictation and a key for the phone's keyboard. What a phone gets, installing the app and what was only checked in a desktop browser: [docs/mobile.md](docs/mobile.md).

Sessions survive browser reloads and dropped connections. A reboot, or a restart of the Docker container, ends them: their tabs stay, and **Resume** starts each one again in its folder, agents with their conversation where their CLI can ([docs/resume.md](docs/resume.md)). A native upgrade restarts the services and leaves tmux running.

## How it works

```
browser -> nginx -> /      static UI (web/)
                 -> /tty   ttyd -> tmux session named after the tab
                 -> /api/  ghostdev server (server/): workspaces, git, agents, files, events
agents  -> ghostdev CLI and Claude Code hooks -> ghostdev server on 127.0.0.1
```

The server has no dependencies and no authentication of its own for browser routes; nginx is the only thing meant to reach it from outside the machine. Its endpoints are documented in [docs/api.md](docs/api.md). State is kept in `GHOSTDEV_STATE_DIR` (`~/.ghostdev`).

## Development

```bash
cd server && npm test                  # server; Node 20 or newer, tmux and git
cd telegram && node --test             # bot
bash install/test/install.test.sh      # installer, staged into a temporary directory
bash config/test/ghostdev-ttyd.test.sh # ttyd launcher
```

| Path | Contents |
|---|---|
| `web/` | Frontend, plain HTML, CSS and JavaScript modules, no build step |
| `server/` | Server (`index.js`, `lib/`, feature modules in `modules/`) and tests |
| `bin/` | `ghostdev` agent command and the status line wrapper |
| `agent-skill/` | Claude Code skill that teaches agents the command |
| `telegram/` | Telegram bot and tests |
| `config/` | tmux and bash settings, ttyd launcher |
| `docker/`, `Dockerfile`, `docker-compose.yml` | Container image |
| `install/` | Native installer, systemd units, nginx sites |
| `docs/` | Documentation |

Bug reports and pull requests are welcome. For a wrong state, include the output of `tmux capture-pane -p -t <session>` (remove anything private) and your Claude Code version.

Changes are listed in [CHANGELOG.md](CHANGELOG.md). ghostdev builds on [ttyd](https://github.com/tsl0922/ttyd), [tmux](https://github.com/tmux/tmux) and [nginx](https://nginx.org). Background images and crew portraits are credited in [web/assets/backgrounds/CREDITS.md](web/assets/backgrounds/CREDITS.md) and [web/assets/crew/CREDITS.md](web/assets/crew/CREDITS.md).

## License

MIT. See [LICENSE](LICENSE). What ghostdev carries from others, with each licence, is in [server/data/NOTICES.txt](server/data/NOTICES.txt) and in **Settings, About**. The names and logos of other services belong to their owners ([docs/brand-assets.md](docs/brand-assets.md)). What leaves your machine, when and how to turn it off: [docs/legal/data-flows.md](docs/legal/data-flows.md).
