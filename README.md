# ghostdev

A self-hosted web terminal for Claude Code: each browser tab is a tmux session, and a dot on the tab shows whether Claude is working, waiting for your reply, or asking for permission.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/hacktheghost/ghostdev)](https://github.com/hacktheghost/ghostdev/commits/main)

![ghostdev with several tabs, one waiting for a permission answer](assets/terminal.png)

## Quick start

Needs Docker with Compose 2.24 or newer.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
docker compose up -d
```

Open <http://127.0.0.1:7680>, run `claude` in the first tab and log in. The first start builds the image, which takes a few minutes. The login and your files are kept in the `ghostdev-home` volume.

## Security

This is a remote shell. Anyone who can reach the page and pass whatever authentication you put in front of it can run commands as the ghostdev user.

- It listens on `127.0.0.1` only, both in Docker and in the native install. It has no authentication by default.
- To use it from another machine, keep it on a VPN, or put it behind a reverse proxy that requires a login and serves HTTPS. `GHOSTDEV_BASIC_AUTH=user:password` adds basic auth over the whole app, but over plain HTTP the password travels unencrypted.
- Do not publish it on a public interface without one of those.

Details and known limits: [docs/SECURITY.md](docs/SECURITY.md). Proxy configuration: [docs/reverse-proxy.md](docs/reverse-proxy.md).

## What you get

- Tabs backed by tmux. Closing a tab or the browser leaves the session running.
- A state dot per tab:

  | Dot | Meaning |
  |---|---|
  | grey, slow pulse | Claude is working |
  | green | Claude is waiting for your reply |
  | amber | Claude is asking for permission |
  | hollow | Claude is not running in this session |

- A count in the page title and a marked favicon when a background tab needs you. Browser notifications and a sound are optional.
- A sessions panel listing every tmux session, and a "peek" view that shows its last lines and lets you answer a prompt without switching tabs.
- A file panel: browse, upload, download, fetch from a URL, rename, move, delete, and edit text files. [docs/file-explorer.md](docs/file-explorer.md)
- A key bar and full-screen panels on phones.
- CPU, memory and disk in the top bar, optionally also for a Proxmox host or your own source. [docs/host-stats.md](docs/host-stats.md)
- An optional Telegram bot that runs Claude Code and can tell you when a session is waiting. [docs/telegram-bridge.md](docs/telegram-bridge.md)
- Interface in English, Spanish, Portuguese and French.

| | |
|---|---|
| ![Sessions panel](assets/sessions.png) | ![Peek view answering a permission prompt](assets/peek.png) |
| ![File panel with the text editor](assets/file-explorer.png) | <img src="assets/mobile.png" alt="Phone view with the key bar" width="260"> |

The state dot is a heuristic: the backend reads the visible terminal screen and matches it against the current Claude Code interface (checked with 2.1.358). A Claude Code update can make it wrong until the patterns are updated. See [docs/claude-status.md](docs/claude-status.md).

## Native install

For a Linux host with systemd and apt, dnf or pacman. It installs ttyd, nginx, tmux and the backend as services. It needs Node.js 18 or newer, and it does not install Claude Code: install that for the user who will own the sessions.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
sudo ./install/install.sh --user youruser --label devbox
```

Add `--dry-run` to see what it would change. `./install/install.sh --help` lists all options. Settings are in `/etc/ghostdev.env`; run the installer again after editing it.

Upgrade: `git pull`, then `sudo ./install/install.sh`. Options you passed before are remembered.

Uninstall: `sudo ./install/install.sh --uninstall`. Settings files, your dotfiles, the ttyd binary, installed packages and backups are kept.

Coming from 1.x? Read [docs/upgrading.md](docs/upgrading.md) first. It also covers Docker upgrades.

## Configuration

Docker reads `.env` next to `docker-compose.yml`; the native install reads `/etc/ghostdev.env`. [`.env.example`](.env.example) lists every variable with its default. The common ones:

| Variable | Default | Effect |
|---|---|---|
| `GHOSTDEV_HOST_ADDR` | `127.0.0.1` | Docker: host address to publish on |
| `GHOSTDEV_HOST_PORT` | `7680` | Docker: host port |
| `GHOSTDEV_NODE_LABEL` | hostname | Name in the top bar |
| `GHOSTDEV_BASIC_AUTH` | none | `user:password` over the whole app |
| `GHOSTDEV_FILES_ROOT` | user's home | Directory the file panel is confined to |
| `GHOSTDEV_FILES_READONLY` | `false` | File panel without writes |
| `GHOSTDEV_SHOW_PUBLIC_IP` | `true` | Look up the public IP at api.ipify.org |

To build the image without Claude Code: `docker compose build --build-arg INSTALL_CLAUDE=false`. Other build arguments are `CLAUDE_CHANNEL` (`latest` or `stable`), `TTYD_VERSION` and `NODE_IMAGE`.

## Using it

Tabs: `+` opens a new session, double-click renames it (this renames the tmux session), middle-click closes the tab, drag reorders, right-click opens the menu (peek, close, kill). Closing a tab only detaches.

| Shortcut | Action |
|---|---|
| `Alt`+`1`…`9` | Go to tab |
| `Alt`+`[`, `Alt`+`]` | Previous, next tab |
| `Alt`+`N` | New tab |
| `Alt`+`W` | Close tab |
| `Alt`+`K` | Find a session |
| `Alt`+`E` | Open or close the file panel |
| `Alt`+`A` | Peek at the next session waiting for you |
| `Shift`+`Enter` | New line in Claude Code |
| `Ctrl`+`V` | Paste from the browser clipboard (`Cmd`+`V` on macOS; `Ctrl`+`Shift`+`V` also works) |
| `Ctrl`/`Cmd`+`S` | Save in the file editor |

Selecting text: tmux handles the mouse, and what you drag over is copied by tmux. Hold `Shift` while dragging (`Option` on macOS) to use the browser's own selection. Browser notifications and clipboard access need HTTPS or `localhost`.

On phones, drag a finger over the terminal to scroll. The key bar provides Esc, Tab, Shift-Tab, a sticky Ctrl, arrows, Ctrl-C, `/`, `-`, `|` and Enter. Long-press a tab for its menu.

Sessions survive browser reloads and dropped connections. They do not survive a reboot, or a restart of the Docker container. A native upgrade restarts ttyd but leaves tmux running.

## How it works

```
browser -> nginx -> /      static UI (web/)
                 -> /tty   ttyd -> tmux session named after the tab
                 -> /api/  Node backend (stats/): stats, sessions, files
```

The backend has no dependencies and no authentication of its own; nginx is the only thing meant to reach it. Its endpoints are documented in [docs/api.md](docs/api.md).

## Development

```bash
cd stats && npm test          # backend; the tmux test is skipped without tmux
cd telegram && node --test    # bot
```

| Path | Contents |
|---|---|
| `web/` | Frontend, plain HTML, CSS and JavaScript, no build step |
| `stats/` | Backend (`server.js`) and tests |
| `telegram/` | Telegram bot and tests |
| `config/` | tmux and bash settings, ttyd launcher |
| `docker/`, `Dockerfile`, `docker-compose.yml` | Container image |
| `install/` | Native installer, systemd units, nginx site |
| `docs/` | Documentation |

Bug reports and pull requests are welcome. For a wrong state dot, include the output of `tmux capture-pane -p -t <session>` (remove anything private) and your Claude Code version.

Changes are listed in [CHANGELOG.md](CHANGELOG.md). ghostdev builds on [ttyd](https://github.com/tsl0922/ttyd), [tmux](https://github.com/tmux/tmux) and [nginx](https://nginx.org).

## License

MIT. See [LICENSE](LICENSE).
