# Using ghostdev

The words, the first workspace, the keyboard and what a phone gets. Each feature has a guide of its own: [the index](README.md).

## Words

| Term | Meaning |
|---|---|
| Project | A git repository inside the files root that you have added |
| Workspace | One task: a git worktree on its own branch. A workspace can also be the project's own checkout or a plain folder |
| Session | A tmux session. A workspace has its own (`gw-<id>-<n>`), running an agent or a shell. Outside workspaces there are plain terminals, and [agents started in a folder](workspaces.md#an-agent-without-a-workspace) |
| Layout | How a workspace's tabs are arranged: split tiles, or floating windows |
| Task | A card on a project's board, with dependencies and an optional human approval |
| Crew | A named team of agents with roles, one of them the lead, that works on a mission by delegating |
| Check | A command that says whether the work is done (tests, lint) |
| Checkpoint | A snapshot of a workspace's files that you can return to |

## First steps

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

On narrow screens the panes collapse into one group of tabs. A finger drag scrolls the terminal and a flick keeps it going, and a key bar provides Esc, Tab, Shift-Tab, a sticky Ctrl, arrows, Ctrl-C, `/`, `-`, `|`, Enter, paste, dictation and a key for the phone's keyboard. What a phone gets, installing the app and what was only checked in a desktop browser: [docs/mobile.md](mobile.md).

Sessions survive browser reloads and dropped connections. A reboot, or a restart of the Docker container, ends them: their tabs stay, and **Resume** starts each one again in its folder, agents with their conversation where their CLI can ([docs/resume.md](resume.md)). A native upgrade restarts the services and leaves tmux running.

## Common settings

Docker reads `.env` next to `docker-compose.yml`; the native install reads `/etc/ghostdev.env`. Every variable and installer option is in [docs/configuration.md](configuration.md). The common ones:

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
