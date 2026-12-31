# Architecture

How ghostdev is put together, for someone about to change it. The endpoints are in [docs/api.md](docs/api.md), and the reasons for the large decisions in [docs/adr/](docs/adr/).

## On a Linux server

```mermaid
flowchart TB
  browser["Browser or installed web app"]
  phone["Paired phone"]
  proxy["Your reverse proxy<br/>(HTTPS, login)"]
  relay["Relay you host<br/>relay/"]
  subgraph machine["Your machine"]
    nginx["nginx, 127.0.0.1:7680"]
    web["Interface, static files<br/>web/"]
    ttyd["ttyd<br/>one websocket per terminal"]
    server["Server<br/>server/, 127.0.0.1:9090"]
    state[("~/.ghostdev<br/>state, worktrees")]
    subgraph tmux["tmux"]
      s1["Agent in worktree A"]
      s2["Agent in worktree B"]
      s3["Shell"]
    end
  end
  browser --> proxy --> nginx
  browser -. "on the machine itself" .-> nginx
  phone <-- "encrypted end to end" --> relay <--> server
  nginx -- "/" --> web
  nginx -- "/tty" --> ttyd --> tmux
  nginx -- "/api" --> server
  server -- "starts, reads, types" --> tmux
  server --- state
  s1 -- "ghostdev command, hooks" --> server
  s2 --> server
```

- **tmux owns the sessions.** The browser and the server can both go away and come back; the agents do not notice. Everything else is built around this.
- **The server** is one Node process without dependencies. It keeps projects and workspaces, makes worktrees, starts agents, reads their state from hooks or from the screen, runs git, and streams events to the interface.
- **nginx** serves the files and is the only door. The server listens on loopback and trusts what is in front of it to have asked who comes in, unless its own sign-in is on.
- **Agents call back** with the `ghostdev` command (`bin/ghostdev`) and with hooks. Each session has a token that says which session it is and what it may do. The skill in `agent-skill/` tells agents what there is.

## In the desktop application

```mermaid
flowchart TB
  subgraph app["ghostdev desktop"]
    window["Window (WebView)<br/>desktop/shell/src-tauri"]
    supervisor["Supervisor<br/>desktop/shell/supervisor"]
    node["The same server, with its own Node<br/>also serves the interface"]
    host["Session host in Rust<br/>desktop/host"]
    ptys["Pseudo-terminals:<br/>agents and shells"]
  end
  window -- "http and websocket on loopback" --> node
  window -- "terminals" --> host
  supervisor -- "starts and watches" --> node
  supervisor -- "starts and watches" --> host
  node -- "control socket (desktop/proto)" --> host --> ptys
```

There is no tmux on Windows, so a program of our own does what tmux does: it holds the terminals, keeps their screen and history, and outlives the window. The server speaks to either through one interface: `server/lib/terminal.js` says what it is, and `tmux.js` and `host-driver.js` are the two behind it. There is no nginx or ttyd either; `server/lib/gateway.js` serves the files and checks a key only the window has. [ADR 0001](docs/adr/0001-desktop-app.md)

## Where things are

| Path | What |
|---|---|
| `server/index.js`, `server/lib/` | The core: configuration, routes, sessions, workspaces, git, agents, access |
| `server/modules/` | One file, and often a folder, for each feature: chat, checks, orchestration (tasks, crews, companies), browser, database, relay and others. `server/lib/modules.js` loads them; one that fails to load does not take the rest with it |
| `server/data/` | Roles of crews, publisher, notices of licences |
| `web/index.html`, `web/js/app/` | The interface and what starts it. Modules the browser loads as they are |
| `web/js/<feature>/`, `web/css/` | One folder and one style sheet for each feature. Texts in `web/js/i18n/` |
| `web/term/` | The terminal page of the desktop application (xterm.js) |
| `bin/` | The `ghostdev` command, hooks and status line; `bin/win/` starts them on Windows |
| `agent-skill/` | What an agent reads about ghostdev |
| `desktop/` | Rust: protocol, session host, supervisor, window, installers |
| `relay/` | The server between a phone and a ghostdev without an open port |
| `telegram/` | The Telegram bot |
| `plugins/` | The small catalogue, and examples |
| `install/`, `docker/`, `config/` | Installer, image, and the settings of nginx, tmux and ttyd |
| `scripts/` | Demo servers, checks of the interface in a real browser, generators |

## What happens when a workspace is created

1. The interface sends `POST /api/workspaces/create`: project, name, base branch, agent, first prompt.
2. `lib/access.js` looks whether the role may do it, and the [resource guard](docs/machine-guard.md) whether the machine can take another agent.
3. `lib/provision.js` fetches the base if it is remote, runs `git worktree add`, copies the ignored files the project lists, and starts the setup command.
4. `lib/launch.js` builds the agent's command line and environment, with the session's token, and it starts in tmux or the session host.
5. The agent's hooks, or `lib/monitor.js` reading its screen, report *working*, *waiting*, *finished*. Each change is an event; `GET /api/events` carries it to every open window.

## State

Everything ghostdev knows is under `GHOSTDEV_STATE_DIR`, by default `~/.ghostdev`: `state.json`, files of the features next to it, and the worktrees. There is no database. Files are written to a temporary name and renamed, so a crash leaves the old one. The interface keeps layout and preferences in the browser.

## Boundaries that matter

- **Browser to server**: requests that change something need the header `X-Ghostdev: 1`, which another site cannot send. Roles are decided in one table, `lib/access.js`.
- **Agent to server**: by token, and only on the agents' own routes. It is a guard for workflows, not a wall: agents run as the same user.
- **What others wrote** (repositories, web pages, issues, plugins, artifacts) is untrusted: shown in frames without scripts of ours, escaped, and marked when it goes into a prompt.

The full list, with what is *not* protected: [docs/SECURITY.md](docs/SECURITY.md).
