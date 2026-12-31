# Configuration

Docker reads `.env` next to `docker-compose.yml`. The native install reads `/etc/ghostdev.env` (the bot also `/etc/ghostdev-telegram.env`); run the installer again, or restart the services, after editing it. [`.env.example`](../.env.example) has the same variables with comments.

## App and ports

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_HOST_ADDR` | `127.0.0.1` | Docker only: host address the ports are published on |
| `GHOSTDEV_HOST_PORT` | `7680` | Docker only: host port of the app |
| `GHOSTDEV_NODE_LABEL` | hostname | Name in the top bar |
| `GHOSTDEV_SHOW_PUBLIC_IP` | `true` | Look up the public IP at api.ipify.org |
| `GHOSTDEV_BASIC_AUTH` | none | `user:password`, no spaces, over the whole app |
| `GHOSTDEV_AUTH` | `off` | `password`: ghostdev's own sign-in. See [Built-in sign-in](#built-in-sign-in). `proxy`: the sign-in of the identity proxy in front. See [Sign-in by a reverse proxy](#sign-in-by-a-reverse-proxy) |
| `GHOSTDEV_AUTH_SESSION_HOURS` | `720` | A session ends this long after signing in |
| `GHOSTDEV_AUTH_IDLE_HOURS` | `168` | A session ends after this long without a request |
| `GHOSTDEV_AUTH_PROXY_HOPS` | `1` | How many proxies of yours a request passes before the server (nginx is one). Decides which entry of `X-Forwarded-For` failed sign-ins are counted against; `0` ignores the header |
| `GHOSTDEV_TRUSTED_PROXIES` | none | Addresses or CIDRs (comma-separated) of the reverse proxy that signs users in. Only requests through it have the user name from `X-Authentik-Username` or `X-Forwarded-User` recorded in the harness audit. With `GHOSTDEV_AUTH=proxy` this list decides whose user name counts, and the default is this machine |
| `GHOSTDEV_CHECK_ORIGIN` | `true` | Refuse terminal websockets from another origin |
| `GHOSTDEV_SHELL` | `tmux new-session -A -s` | Command a tab runs; the session name is appended. Ignored for `gw-` names |
| `GHOSTDEV_STATS_PORT` | `9090` | Port of the ghostdev server |
| `GHOSTDEV_STATS_BIND` | `127.0.0.1` | Its listen address. The units and the container force `127.0.0.1` |
| `GHOSTDEV_TTYD_PORT` | `7681` | Port of ttyd |
| `GHOSTDEV_WEB_ROOT` | none | Folder of the interface (`web/`). When set, the server is its own gateway: it serves the interface, the API under `/api` and the terminal page under `/tty/` on `GHOSTDEV_STATS_PORT`, without nginx or ttyd. It then refuses to start on an address that is not loopback. For the desktop app; a server install leaves it unset. See [SECURITY.md](SECURITY.md#the-gateway) |
| `GHOSTDEV_DESKTOP_VERSION`, `GHOSTDEV_DESKTOP_PACKAGE` | none | Set by the desktop application for its own server: its version, and which package it is (`linux-x64-deb`…). Do not set them on a server |
| `GHOSTDEV_PUBLISHER_FILE` | `server/data/publisher.json` | For looking at About with other facts in a throwaway server. To change who publishes ghostdev, see [publisher.md](publisher.md) |
| `GHOSTDEV_ENTER_KEY` | none | With the gateway: a one-time key. `GET /api/local/enter?k=<key>` trades it for the access cookie that everything but `/api/healthz`, `/agent/…` and `/hooks/…` then requires. Whoever starts the server makes it up (32 random bytes) and opens that address first. Without it the gateway asks for no cookie, which is for development only. Removed from the environment agents inherit |
| `GHOSTDEV_STOP_ON_STDIN` | off | `1`: the server also stops cleanly when its standard input closes. For the desktop app, which runs it as a child process |
| `GHOSTDEV_TMUX_SOCKET` | `default` for `~/.ghostdev`, else `gd-<hash>` | tmux socket name (`-L`) or path (`-S`). When unset, the user's `~/.ghostdev` keeps the default tmux server and any other `GHOSTDEV_STATE_DIR` gets a stable private socket (`gd-` + 12 hex digits of SHA-256 of its real path). Set `default` to force the default tmux server with a custom state directory (the installer writes this on upgrade when `GHOSTDEV_STATE_DIR` is non-default) |
| `GHOSTDEV_TMUX_USER` | none | A server running as root reads this user's tmux. Workspaces cannot be started in that setup. For the tmux socket, this user's `~/.ghostdev` then counts as a default state directory too (root's own still does), so a `GHOSTDEV_STATE_DIR` there reads their default tmux server |
| `GHOSTDEV_TERMINAL` | `tmux` | Terminal backend: `tmux` or `host` (the Rust session host `ghostdev-host`, for the desktop app) |
| `GHOSTDEV_HOST_ENDPOINT` | from `<state dir>/host.json` | Control socket (Unix) or named pipe (Windows) of `ghostdev-host` when `GHOSTDEV_TERMINAL=host` |
| `GHOSTDEV_HOST_TOKEN` | from `<state dir>/host.json` | Control protocol token of `ghostdev-host`. Removed from the environment sessions inherit |
| `GHOSTDEV_HOST_TOKEN_FILE` | `<state dir>/host.json` | Path to the host's `host.json` (or a plain token file) read on connect and reconnect |
| `GHOSTDEV_HOST_BIN` | none | Windows only: full path of `ghostdev-host.exe`. Checks, git commands that can run hooks, the AI command for commit messages, model and usage questions to agent CLIs and the MCP hub's servers then run in a Job Object, so that what they start ends with them ([what each one ends](../desktop/README.md#commands-the-server-runs-on-windows)). The desktop application sets it. Without it they are ended with `taskkill`, which does not find what a program that has already ended left behind |

## Built-in sign-in

Off by default. What it protects, what stays open and what it does not do: [SECURITY.md](SECURITY.md#built-in-sign-in).

1. Set the password, as the user ghostdev runs as. It is asked for twice without echo; it can also be piped in or read from the first line of a file, and is never an argument:

   ```bash
   ghostdev auth set-password                    # asks; the user name defaults to your own
   ghostdev auth set-password --user ada < secret.txt
   ghostdev auth set-password --file /run/secrets/ghostdev
   ```

   Native install: `sudo -u <user> ghostdev auth set-password`. Docker: `docker compose exec ghostdev ghostdev auth set-password` (with `-T` when piping). The hash goes to `auth.json` in the state directory (`--state-dir DIR` or `GHOSTDEV_STATE_DIR` when it is not `~/.ghostdev`).
2. Turn it on. Native install: `sudo ./install/install.sh --auth password`, which writes `GHOSTDEV_AUTH=password` to `/etc/ghostdev.env`, renders the nginx site again so that the terminal asks the server first, and restarts the server. Docker: `GHOSTDEV_AUTH=password` in `.env`, then `docker compose up -d`. Setting the variable and restarting only the server protects the API and **not the terminal**: the nginx site must be rendered again.
3. Serve it over HTTPS, and set `GHOSTDEV_PUBLIC_ORIGIN=https://...` so that the cookie is `Secure` whatever the proxy reports.

Changing the password is step 1 again; it signs every session out, and so does `ghostdev auth logout-all`. `ghostdev auth status` says whether a password is set. No restart is needed for any of the three. Other people, with roles: [sharing.md](sharing.md). To turn the sign-in off: `--auth off` (or remove the variable) and run the installer again.

## Sign-in by a reverse proxy

`GHOSTDEV_AUTH=proxy`: ghostdev takes the user name from a header that an identity proxy (Authentik, Authelia, oauth2-proxy) sets. **Read what it relies on first**: [reverse-proxy.md](reverse-proxy.md#sign-in-by-the-proxy), with a worked example.

| Variable | Default | Purpose |
|---|---|---|
| `GHOSTDEV_AUTH_PROXY_OWNER` | none, required | The Owner's user name at the identity provider, exactly |
| `GHOSTDEV_AUTH_PROXY_SECRET` | none, required | 32 to 256 letters, digits, `-` and `_` that the proxy sends as `X-Ghostdev-Proxy-Secret`. The installer makes it; by hand, `openssl rand -hex 32`. Not passed to terminals or agents |
| `GHOSTDEV_TRUSTED_PROXIES` | this machine | Addresses or CIDRs the proxy connects from. Required by the installer and by Docker |
| `GHOSTDEV_AUTH_PROXY_HEADER` | `X-authentik-username` | The header with the user name |
| `GHOSTDEV_AUTH_PROXY_NEW_USERS` | `refuse` | `viewer`: people the Owner has not added come in as Viewer, without projects |
| `GHOSTDEV_AUTH_PROXY_LOGOUT_URL` | none | Where "Sign out" leads, such as `/outpost.goauthentik.io/sign_out`. Without it there is no such button |

The nginx site changes with these, so run the installer again (or recreate the container) after changing them by hand. The server does not start when one is missing or wrong.

## Remote access

Off unless `GHOSTDEV_RELAY_URL` is set. Set-up: [remote-access.md](remote-access.md).

| Variable | Default | Purpose |
|---|---|---|
| `GHOSTDEV_RELAY_URL` | none | `https://` address of the relay, without a path. `http://` only on this machine |
| `GHOSTDEV_RELAY_TOKEN` | none | One of the relay's `RELAY_TOKENS`. Not passed to terminals or agents |
| `GHOSTDEV_RELAY_PAGE_URL` | the relay | Where phones load the page from, when a copy of `relay/shell/` is hosted elsewhere |
| `GHOSTDEV_RELAY_DEVICE_DAYS` | `30` | A phone that does not connect for this long is unpaired |
| `GHOSTDEV_RELAY_TARGET` | found by itself | `http://` address of the web app on this machine. Needed when nginx listens elsewhere than `127.0.0.1:7680` |

The relay's own settings are in `relay/relay.env.example`.

## Machines

Using other ghostdev servers from this one has no variables: it is off until a machine is added or let in, in Settings, Machines ([machines.md](machines.md)). Pairings are in `<state>/machines/machines.json`. A machine that is used by others opens its terminals at `GHOSTDEV_TTYD_PORT` with `GHOSTDEV_BASIC_AUTH`, so the server needs the same values as ttyd; the installer and the Docker image see to it.

The copy that runs on a machine [added by SSH](machines.md#by-ssh) gets its settings from the ghostdev that starts it, `GHOSTDEV_SSH_KEYS` (the folder that says who may come in) and `GHOSTDEV_TMUX_CONF` (the file a new tmux server starts with) among them; they are not meant to be set by hand. Lines `GHOSTDEV_...=value` in `~/.ghostdev/remote/env` on that machine add to them.

## Agent workspaces

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_STATE_DIR` | `~/.ghostdev` | State: workspaces, events, tasks, hook files, history. A path other than the user's `~/.ghostdev` also gets its own tmux socket unless `GHOSTDEV_TMUX_SOCKET` is set |
| `GHOSTDEV_WORKTREES_DIR` | `worktrees/` in the state directory, or `.ghostdev-worktrees` in the files root when the state directory is outside it | Where worktrees are created; must be inside `GHOSTDEV_FILES_ROOT` or another allowed folder. Projects outside the files root have their worktrees here too |
| `GHOSTDEV_LOGIN_PATH` | `true` | Also look for agents and tools on the login shell's `PATH` |
| `GHOSTDEV_UPDATE_URL` | `updates.url` of [the publisher file](publisher.md), none yet | Desktop application only: the `https` address of the update server ([desktop-updates.md](desktop-updates.md)). `off`: never look, and the switch in Settings cannot turn it on |
| `GHOSTDEV_UPDATE_ALLOW_HTTP` | none | `1`: that address may be plain `http` on a local network. The signature of every package is checked all the same |
| `GHOSTDEV_UPDATES_DIR` | none | Any server: hand out this folder at `/updates/`, to everybody, as an update server for desktop applications ([how](desktop-updates.md#served-by-ghostdev)) |
| `GHOSTDEV_AGENT_UPDATES` | on | `off`: never look for new versions of the agent CLIs, PowerShell and Git, and never update them by itself. Installed versions are still shown, and installing or updating by hand still works: opening that dialog asks for the newest version. See [software.md](software.md#keeping-it-up-to-date) |
| `GHOSTDEV_AGENT_MODELS` | on | `off`: never ask an agent CLI for its models (this starts it for a moment, without a prompt); the table that comes with ghostdev is used. See [handoff.md](handoff.md#models) |
| `GHOSTDEV_AGENT_MODELS` | on | `off`: never ask an agent CLI for its models; the table that comes with ghostdev is used. See [handoff.md](handoff.md#models) |
| `GHOSTDEV_DEFAULT_SHELL` | `auto` | Shell of new terminals, and on Windows of check commands. Set here, it takes the choice away from the desktop application's setup page. Values: `auto`, one of `bash`, `zsh`, `pwsh`, `powershell`, `cmd`, `gitbash`, or the absolute path of a shell. `auto` is `$SHELL` when it is bash or zsh, else bash; on Windows PowerShell 7 when installed, else Windows PowerShell. A shell that is not installed falls back to `auto`. Until the desktop app's terminal backend exists, this only changes what `GET /shells` reports: terminals are still started by tmux |
| `GHOSTDEV_SHELL_INIT` | on | `off` starts PowerShell and cmd terminals without the prompt hook that reports the current folder (Windows only) |
| `GHOSTDEV_RESTORE_SESSIONS` | `ask` | Sessions that died in a reboot: `ask` (the web UI offers to resume them, and its setting may resume all at startup), `auto` (always resumed when the server starts) or `off`. `auto` and `off` take the setting away from the web UI. See [resume.md](resume.md) |
| `GHOSTDEV_CLI_BIN` | the installed `ghostdev` | The command given to agents |
| `GHOSTDEV_AGENT_TOOLS` | on | ghostdev's own tools in its MCP server ([agent-cli.md](agent-cli.md#what-each-agent-knows-from-the-start)); `off` leaves them out |
| `GHOSTDEV_SKILL_DIR` | the installed skill | Claude Code skill given to agents; `off` leaves it out |
| `GHOSTDEV_PLUGIN_CATALOG` | the installed catalog | Folder with the `catalog.json` of the [plugins](plugins.md) offered in Settings |
| `GHOSTDEV_HOOK_BIN` | the installed `ghostdev-hook` | Command hook that reports the start of a Claude Code session |
| `GHOSTDEV_STATUSLINE_BIN` | the installed `ghostdev-statusline` | Status line wrapper that reports context and usage |
| `GHOSTDEV_ANTIGRAVITY_USAGE` | on | `off` disables polling `agy usage` for the Antigravity quota meter |
| `GHOSTDEV_CODEX_USAGE` | on | `off` disables asking `codex app-server` for the Codex limits |
| `GHOSTDEV_QWEN_USAGE` | on | `log`: read only Qwen Code's usage records (`~/.qwen/usage/`), never start it to read the weekly limit from its `/usage` screen. `off`: no Qwen meter |
| `GHOSTDEV_TRUST_WORKTREES` | on | Pass session-only folder-trust flags (`--skip-trust` for Gemini CLI, `--settings` for Antigravity CLI) when ghostdev starts them in one of its own worktrees; `off` (or `false`) disables |
| `GHOSTDEV_GIT_TIMEOUT_MS` | `120000` | Longest a fetch, pull or push may take |
| `GHOSTDEV_AI_CMD` | `claude -p`, small model, no tools | Writes commit messages: prompt on stdin, message on stdout; split on spaces |

## Crews, automations, messages

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_CREW_MAX` | `12` | Most crew agents at work at once, across all crews |
| `GHOSTDEV_COMPANY_TICK_MS` | `10000` | How often [companies](companies.md) look at their rhythm and brakes |
| `GHOSTDEV_COMPANY_TIDY_MS` | `120000` | How long after its cycle a chief's workspace is archived |
| `GHOSTDEV_AUTO_MAX` | `4` | Most workspaces started by automations working at once |
| `GHOSTDEV_DELIVERY` | on | `off` stops ghostdev from typing queued messages into agents |
| `GHOSTDEV_DELIVERY_RETRY_MS` | `2000` | How often a queued message is retried |
| `GHOSTDEV_DELIVERY_COOLDOWN_MS` | `6000` | Least time between two lines typed into one agent |

## Resource guard

See [machine-guard.md](machine-guard.md). What is set in Settings, Machine wins over these, except `GHOSTDEV_GUARD=off`.

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_GUARD` | `on` | `watch` measures and warns only; `off` turns it off and locks the setting |
| `GHOSTDEV_GUARD_MEM_MB` | from the machine | Memory available at which *tight*, *under pressure* and *emergency* begin, such as `3280,1968,976` |
| `GHOSTDEV_GUARD_LOAD` | `1.1,1.6,2.4` | The same as load per core |
| `GHOSTDEV_GUARD_DISK_MB` | from the disk | Free disk space for *tight* and *under pressure* |
| `GHOSTDEV_GUARD_HEAVY` | `1` | Heavy commands (`ghostdev run-heavy`) at a time |
| `GHOSTDEV_GUARD_SCOPES` | `auto` | `off` never puts agents in systemd scopes |

## Checks and history

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_CHECKS_MAX` | `4` | Checks running at once |
| `GHOSTDEV_CHECK_OUTPUT_KB` | `16` | Output tail kept per run |
| `GHOSTDEV_CHECK_DEBOUNCE_MS` | `2000` | Wait after a turn ends before `onStop` checks run |
| `GHOSTDEV_CHECKPOINTS_KEEP` | `50` | Checkpoints kept per workspace |
| `GHOSTDEV_CHECKPOINTS_DAYS` | `14` | Days checkpoints are kept (the newest always stays) |
| `GHOSTDEV_TIMELINE_DAYS` | `14` | Days of activity kept |
| `GHOSTDEV_HARNESS_USER_WRITE` | `false` | Let the harness manager write `~/.claude` |

## Preview

Off unless a port and an origin are set. See [workspaces.md](workspaces.md#preview) and [reverse-proxy.md](reverse-proxy.md#previews).

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_PREVIEW_PORT` | none (Docker: `9091` when the origin is set) | Internal port of the preview proxy; not the public one |
| `GHOSTDEV_PREVIEW_ORIGIN` | none | Address browsers use to reach previews, such as `https://preview.example.com`. Must differ from the app's |
| `GHOSTDEV_PREVIEW_BIND` | `127.0.0.1` | Listen address of the preview proxy |
| `GHOSTDEV_PREVIEW_TIMEOUT_MS` | `60000` | Wait for a dev server to start answering |
| `GHOSTDEV_PUBLIC_ORIGIN` | none | Address(es) of the app; a preview origin equal to one is refused |
| `GHOSTDEV_PREVIEW_HOST_PORT` | `7690` | Docker only: host port for previews. The mapping is commented out in `docker-compose.yml` |

## Agent browser

See [agent-browser.md](agent-browser.md). Where pages may go is set in the interface, not here.

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_BROWSER_BIN` | found on the `PATH` or where installers put it | Chromium, Chrome or Edge to use; `off` turns agent browsers off |
| `GHOSTDEV_BROWSER_MAX` | `3` | Browsers at once |
| `GHOSTDEV_BROWSER_TABS` | `8` | Tabs in one browser |
| `GHOSTDEV_BROWSER_IDLE_MINUTES` | `15` | Close one nobody uses or watches |
| `GHOSTDEV_BROWSER_MAX_MEMORY_MB` | `1536` | Close one that uses more (Linux) |
| `GHOSTDEV_BROWSER_MIN_FREE_MB` | `500` | Start none when less memory is free (Linux, Windows) |
| `GHOSTDEV_BROWSER_DOWNLOAD_MB` | `50` | Largest download |
| `GHOSTDEV_BROWSER_NAVIGATION_MS` | `30000` | Wait for a page |
| `GHOSTDEV_BROWSER_NO_SANDBOX` | none | `1` starts Chromium without its sandbox, for containers that cannot have one |

## Databases

See [database-panel.md](database-panel.md). Connections are made in the interface, not here.

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_DB` | on | `off` turns the Database panel and `ghostdev db` off |
| `GHOSTDEV_DB_TIMEOUT` | `15` | Seconds a statement may take |
| `GHOSTDEV_DB_MAX_ROWS` | `1000` | Rows of a result |
| `GHOSTDEV_DB_MAX_MB` | `4` | Size of a result |
| `GHOSTDEV_DB_EXPORT_ROWS` | `50000` | Rows of a CSV export |

## Files

See [file-explorer.md](file-explorer.md).

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_FILES_ENABLED` | `true` | `false` removes the file panel, its API and the harness manager |
| `GHOSTDEV_FILES_ROOT` | user's home | Directory that files and projects are confined to |
| `GHOSTDEV_EXTRA_ROOTS` | none | More folders that files and projects may use, absolute, separated by `:` (`;` on Windows). System folders, other users' homes and the state directory are left out, with a line in the log. Folders can also be allowed in **Settings > Files > Allowed folders**, or when you choose one with **Open folder…** or **Browse…**, which look on the whole machine; see [workspaces.md](workspaces.md#open-a-folder) and [SECURITY.md](SECURITY.md#allowed-folders) |
| `GHOSTDEV_FILES_READONLY` | `false` | Browse and download only; the harness manager cannot write |
| `GHOSTDEV_MAX_UPLOAD_MB` | `2048` | Largest upload |
| `GHOSTDEV_FETCH_URL` | `true` | "Download from URL" |

Files [given to agents](files-drop.md):

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_DROP_MAX_MB` | `1024` | Largest file; never above `GHOSTDEV_MAX_UPLOAD_MB` |
| `GHOSTDEV_DROP_TOTAL_MB` | `4096` | Most in one go |
| `GHOSTDEV_DROP_MAX_FILES` | `1000` | Most files in one go |
| `GHOSTDEV_DROP_KEEP_DAYS` | `30` | Days until they are deleted; `0` keeps them |
| `GHOSTDEV_FILES_REQUEST_HOURS` | `24` | How long a request of an agent stays open |
| `GHOSTDEV_FILES_REQUEST_PENDING` | `5` | Open requests per workspace |

[Artifacts](artifacts.md), the pages agents publish:

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_ARTIFACT_LINKS` | | `off` forbids share links. Without it they are off until turned on in the app |
| `GHOSTDEV_ARTIFACT_MAX_MB` | `25` | Largest version |
| `GHOSTDEV_ARTIFACT_MAX_FILES` | `500` | Most files in a version |
| `GHOSTDEV_ARTIFACT_VERSIONS` | `20` | Versions kept of each |
| `GHOSTDEV_ARTIFACT_MAX` | `100` | Artifacts per workspace |
| `GHOSTDEV_ARTIFACT_TOTAL_MB` | `500` | Everything a workspace has published |

## Host stats

See [host-stats.md](host-stats.md).

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_PROXMOX_ENABLED` | `false` | Read a Proxmox host's stats |
| `GHOSTDEV_PROXMOX_HOST` | none | Proxmox address |
| `GHOSTDEV_PROXMOX_TOKEN_ID` | none | Read-only API token ID |
| `GHOSTDEV_PROXMOX_TOKEN_SECRET` | none | Its secret |
| `GHOSTDEV_PROXMOX_NODE` | first node | Node name |
| `GHOSTDEV_HOST_STATS_MODULE` | none | Your own provider; replaces Proxmox |

## Telegram bridge

See [telegram-bridge.md](telegram-bridge.md). Off unless a token is set.

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_TELEGRAM_TOKEN` (or `TELEGRAM_BOT_TOKEN`) | none | Bot token |
| `GHOSTDEV_TELEGRAM_CHAT_IDS` (or `TELEGRAM_CHAT_ID`) | none | Allowed chats, comma-separated; required |
| `GHOSTDEV_TELEGRAM_WORKDIR` | user's home | Where Claude runs |
| `GHOSTDEV_TELEGRAM_PERMISSION_MODE` | `default` | Passed to `claude` |
| `GHOSTDEV_TELEGRAM_MODEL` | Claude's own | Passed to `claude --model` |
| `GHOSTDEV_TELEGRAM_SYSTEM_PROMPT` | none | Appended to the system prompt |
| `GHOSTDEV_TELEGRAM_TIMEOUT_MIN` | `30` | Minutes before a run is stopped |
| `GHOSTDEV_TELEGRAM_LANG` | `en` | `en` or `es` |
| `GHOSTDEV_TELEGRAM_CLAUDE_BIN` | `claude` | Claude Code executable |
| `GHOSTDEV_TELEGRAM_STATE` | `~/.ghostdev-telegram.json` | Bot state file |
| `GHOSTDEV_TELEGRAM_NOTIFY` | `false` | Message you when a session needs you, asks for files or fails |
| `GHOSTDEV_TELEGRAM_NOTIFY_FINISHED` | `false` | With the above, also when an agent finishes a turn |
| `GHOSTDEV_TELEGRAM_NOTIFY_AFTER_SEC` | `60` | Only after at least this long working |
| `GHOSTDEV_TELEGRAM_APP_URL` | none | Address you open ghostdev at, for the links in messages about files an agent asks for |
| `GHOSTDEV_TELEGRAM_AGENT_NOTIFY` | `true` | Let agents send you messages/files with `ghostdev notify`; `false` disables it in both the server and the bot |
| `GHOSTDEV_TELEGRAM_MAX_FILE_MB` | `20` | Largest file an agent may attach via `ghostdev notify` (in MB, capped at Telegram's 50 MB limit) |
| `GHOSTDEV_TELEGRAM_NOTIFY_PER_SESSION` | `10` | Most `ghostdev notify` calls one session may make per hour |
| `GHOSTDEV_TELEGRAM_NOTIFY_PER_HOUR` | `30` | Most `ghostdev notify` calls across all sessions per hour |

## Variables ghostdev sets itself

Do not configure these. Workspace sessions get `GHOSTDEV_URL`, `GHOSTDEV_WS`, `GHOSTDEV_TOKEN`, `GHOSTDEV_SESSION`, `GHOSTDEV_WORKSPACE`, `GHOSTDEV_API`, `GHOSTDEV_CLI`, `GHOSTDEV_SKILL` and `GHOSTDEV_AGENT_HINT`. Checks get `GHOSTDEV_WORKSPACE` and `GHOSTDEV_CHECK`. `GHOSTDEV_FAKE_AGENT` exists for the tests. So do `GHOSTDEV_AGENT_PATH` (agent commands are looked for in these folders only, instead of the login `PATH` and the usual install folders) and `GHOSTDEV_AGENT_REGISTRY` (a registry to ask instead of the public one; honoured only for an `http://` address on loopback; the vendors' hosts are then not probed either), `GHOSTDEV_NODE_DIST` (the same for nodejs.org/dist), and `GHOSTDEV_SOFTWARE_SOURCES` (the same for everything else ghostdev downloads to install programs: `https://host/path` is asked as `/-/src/host/path` there), with which `GHOSTDEV_SOFTWARE_EVERY_MS` sets how often updates are looked for.

## Installer options

`sudo ./install/install.sh [options]`. Options are remembered in `/etc/ghostdev/install.conf` or written to the settings files, so a later run without options keeps them.

| Option | Meaning |
|---|---|
| `--user USER` | Owner of the sessions (default: `$SUDO_USER`, else `ghost`) |
| `--port PORT` | nginx port (7680) |
| `--bind ADDR` | nginx listen address (127.0.0.1) |
| `--label LABEL` | Name in the top bar |
| `--allow LIST`, `--no-allow` | Only these client addresses or CIDRs, plus localhost; remove the restriction |
| `--preview-port PORT`, `--preview-origin URL`, `--no-preview` | nginx port and browser address for previews; turn them off |
| `--public-origin URL` | Address of the app (`GHOSTDEV_PUBLIC_ORIGIN`) |
| `--basic-auth U:P`, `--no-basic-auth` | Password over the whole app; remove it |
| `--auth password`, `--auth off` | ghostdev's own sign-in (`GHOSTDEV_AUTH`); the password is set with `ghostdev auth set-password` |
| `--auth proxy` with `--sso-owner NAME`, `--sso-proxy LIST` | [Sign-in by a reverse proxy](#sign-in-by-a-reverse-proxy). Optional: `--sso-header NAME`, `--sso-new-users refuse\|viewer`, `--sso-logout-url URL` |
| `--agent-limits` | A memory limit and processor share for every agent session (`loginctl enable-linger`), see [machine-guard.md](machine-guard.md#protection-by-the-system). Not undone by `--uninstall` |
| `--ttyd-version VER` | ttyd release (1.7.7) |
| `--telegram-token T`, `--telegram-chat IDS` | Set up the bot |
| `--dry-run` | Show what would change |
| `--uninstall` | Remove services and app files; keeps settings, dotfiles and state |
| `--force` | Replace a foreign `ttyd.service` or an edited nginx site (both backed up) |
| `--root DIR` | Stage files under a directory; no packages, downloads or services |
| `-h`, `--help` | Help |

## Sessions after a reboot

What `GHOSTDEV_RESTORE_SESSIONS` decides, what is brought back and how, and the setting that puts idle agents to sleep: [resume.md](resume.md).

