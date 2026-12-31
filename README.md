<div align="center">

<img src="web/brand/app-icon.svg" alt="" width="88">

# ghostdev

**Terminals and coding agents in one window.**

Run Claude Code, Codex, Gemini CLI and other command-line agents on your own machine, each task in its own git worktree. Drive them from a browser, a desktop window or a phone. They keep working when you close it.

[![CI](https://github.com/hacktheghost/ghostdev/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hacktheghost/ghostdev/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/hacktheghost/ghostdev?include_prereleases&label=release)](https://github.com/hacktheghost/ghostdev/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quick start](#quick-start) · [Features](#features) · [Status](#status) · [Documentation](docs/README.md) · [Changelog](CHANGELOG.md) · [Español](README.es.md)

</div>

![A workspace: the terminal with the tests passing, and the changes of its branch beside it](docs/images/workspace.webp)

## Who it is for

- **You run more than one agent at a time** and want to see at a glance which one works, which one has finished and which one waits for you.
- **You want your agents on your own machine or server**, with your files, your keys and the subscriptions you already have. ghostdev calls no model itself and has no account to sign up for.
- **You leave the desk.** The same sessions are there from a phone.

It is not a sandbox: an agent works with the rights of the user that runs it. [What is protected and what is not](docs/SECURITY.md).

## Quick start

Three ways to run it. All of them listen on `127.0.0.1` only.

### Linux server or workstation

Needs systemd, `apt`, `dnf` or `pacman`, and Node.js 20 or newer. The installer sets up ttyd, nginx, tmux, git and ghostdev as services; install the agents you use yourself, for the user that will own the sessions.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
sudo ./install/install.sh --user "$USER" --dry-run   # shows what it would change
sudo ./install/install.sh --user "$USER"
```

Open <http://127.0.0.1:7680>. To upgrade: `git pull`, then `sudo ./install/install.sh`; it remembers your options. To remove it: `sudo ./install/install.sh --uninstall`, which keeps your settings and state.

### Docker

Needs Docker with Compose 2.24 or newer. The image is built on your machine, with Claude Code in it. Nobody has run the image of 3.0 yet; the Linux installer is the proven way.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
docker compose up -d --build
```

Open <http://127.0.0.1:7680>. Your files and sign-ins are kept in the volume `ghostdev-home`, ghostdev's own state in `ghostdev-state`.

### Desktop application (Windows, Linux)

An **unsigned preview**. Download it from [Releases](https://github.com/hacktheghost/ghostdev/releases); it brings its own Node and terminal host. On Windows it needs neither WSL nor an administrator.

| System | File |
|---|---|
| Windows 10 and 11, x64 | `ghostdev_<version>_x64-setup.exe` |
| Debian 12, Ubuntu 22.04 or newer | `.deb` |
| Fedora and others with RPM | `.rpm` |
| Other Linux, x86-64 with glibc 2.35 or newer | `.AppImage` |

Windows will say that it does not know the publisher. Compare the file with `SHA256SUMS` from the same release before you go on: [what to expect and how to check](desktop/README.md#what-windows-says-about-an-unsigned-installer).

### From another machine

This is a remote shell: whoever reaches it can run commands as you. Keep it on a VPN, put it behind [a proxy with a login and HTTPS](docs/reverse-proxy.md), turn on [the built-in sign-in](docs/configuration.md#built-in-sign-in), or pair a phone through [a relay you host](docs/remote-access.md). Never expose the port directly.

## Features

### Agents and sessions

- **One worktree and branch per task**, so agents do not overwrite each other, with a setup command and ignored files such as `.env` copied in. [Workspaces](docs/workspaces.md)
- **Claude Code, Codex, Gemini CLI, opencode, GitHub Copilot CLI, Qwen Code, Kiro CLI, Pi, Antigravity CLI**, a plain shell, or any command of yours.
- **A state for each session**: working, waiting for you, asking for permission, finished, failed. [How it is known](docs/claude-status.md)
- **Review where the work is**: diffs, staging by file, hunk or line, notes to the agent on a line, commits, pull requests and issues. [Pull requests](docs/pull-requests-and-issues.md)
- **The same prompt to several agents**, compared side by side; work handed from one agent to another. [Handing over](docs/handoff.md)
- **Checks, checkpoints and a timeline**: a command that says when work is done, and files you can return to. [Checks and history](docs/checks-and-history.md)
- **A browser and a database panel** agents can use while you watch. [Browser](docs/agent-browser.md), [databases](docs/database-panel.md)

![The diff of a file, with what changed inside each line](docs/images/review.webp)

### Crews and companies

- **Crews**: a named team with roles. The lead splits a mission, delegates and answers for the result. [Crews](docs/crews.md)
- **Companies**: crews as departments with standing objectives, and a chief that proposes what each does next. You approve, or give it limits: budgets, quiet hours, a switch that stops everything. [Companies](docs/companies.md)
- **A task board, messages and automations** on a schedule, on GitHub events or by webhook. [Automations](docs/automation-triggers.md)

![A crew on a mission: who does what, and who waits for you](docs/images/crew.webp)

![A company: the chief's plan waits for approval](docs/images/company.webp)

### Desktop and phone

- **Phone**: the interface laid out for a narrow screen, with a key bar for the terminal, chat view and notifications; installable as a web app. [On a phone](docs/mobile.md)
- **Desktop application** for Windows and Linux, whose sessions outlive the window. [Desktop](desktop/README.md)
- **Several machines** in one sidebar, over HTTPS or SSH. [Machines](docs/machines.md)
- English, Spanish, Portuguese and French.

<p align="center">
<img src="docs/images/phone-list.webp" alt="Phone: workspaces and the state of each agent" width="250">
<img src="docs/images/phone-terminal.webp" alt="Phone: a terminal with the key bar" width="250">
<img src="docs/images/phone-crew.webp" alt="Phone: a crew on a mission" width="250">
</p>

### Providers and MCP

- **Model providers**: DeepSeek, Kimi, Z.ai, OpenRouter, Ollama, LM Studio or a compatible address, used as an agent like the others, with what each session cost and daily and monthly caps. [Providers](docs/providers.md)
- **MCP hub**: a server written down once reaches the agents of the projects you choose, and tools that change something wait for your yes. [MCP hub](docs/mcp-hub.md)
- **Plugins**: themes, panels, skills and MCP servers. [Plugins](docs/plugins.md)

![A model provider: balance, spending by day and caps](docs/images/providers.webp)

### Safety

- **Roles**: invite people to chosen projects as Viewer, who only looks, or Editor, who has your shell. [Sharing](docs/sharing.md)
- **Resource guard**: watches memory and processor, and holds back or pauses agents before the machine runs out. [Resource guard](docs/machine-guard.md)
- **No telemetry.** Every request that leaves your machine, what it carries and how to turn it off: [one list](docs/legal/data-flows.md).
- **Reviewed**: the [security audit](docs/security/audit-v3.md) and [a later review](docs/review/2026-12-29-security-review.md) are published, with what they found.

![The resource guard: memory, processor and what each agent uses](docs/images/machine.webp)

## Status

**3.0 is a preview: usable, tested automatically, and not yet proven in many hands.**

| | |
|---|---|
| Tested on every change | The server on Linux and Windows, the interface's logic, the installer |
| Seen working | The interface in desktop Chromium, mostly with stand-in agents |
| Not tried yet | Real phones and tablets, Safari, Firefox, screen readers, several real agent CLIs from end to end |
| Not signed | The desktop installers. There is no macOS build |

[docs/status.md](docs/status.md) says it feature by feature. [ROADMAP.md](ROADMAP.md) says what comes next.

The pictures here are the real interface on a demo server with made-up projects; the agents in them are stand-ins ([how they are made](docs/images/README.md)).

## How it works

```mermaid
flowchart LR
  you[Browser, desktop window or phone] --> nginx
  nginx --> ui[Interface<br/>web/]
  nginx --> ttyd --> tmux
  nginx --> server[Server<br/>server/]
  server --> tmux[tmux sessions]
  tmux --> agents[Agents and shells<br/>one worktree each]
  agents -- ghostdev command, hooks --> server
```

A Node server without dependencies, an interface in plain HTML, CSS and JavaScript without a build step, and tmux, which is why sessions survive the browser and the server. The desktop application has a session host in Rust in place of tmux, ttyd and nginx. [ARCHITECTURE.md](ARCHITECTURE.md)

## Help and contributing

- **Documentation**: [the index](docs/README.md), in the order a newcomer needs it.
- **Something is wrong**: [Support](docs/SUPPORT.md) says what to send. A security problem goes [another way](SECURITY.md).
- **You want to change something**: [CONTRIBUTING.md](CONTRIBUTING.md) has the commands, the style and how changes are tested. Everyone here follows the [code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE). What ghostdev carries from others, with each licence: [NOTICES.txt](server/data/NOTICES.txt), also in **Settings, About**. It builds on [tmux](https://github.com/tmux/tmux), [ttyd](https://github.com/tsl0922/ttyd), [nginx](https://nginx.org) and [Tauri](https://tauri.app). Pictures by others are credited for [backgrounds](web/assets/backgrounds/CREDITS.md) and [portraits](web/assets/crew/CREDITS.md). The names and logos of other products belong to their owners, who have no part in ghostdev ([marks](docs/brand-assets.md)).
