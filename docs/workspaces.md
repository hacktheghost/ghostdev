# Workspaces and the tools around them

Endpoints for everything here are in [api.md](api.md).

## Projects, workspaces, sessions

A **project** is a git repository inside `GHOSTDEV_FILES_ROOT`. ghostdev finds repositories up to three levels down, or you give a path. Adding a project changes nothing in it; removing it forgets it and deletes no files.

A **workspace** is one task. There are three kinds:

- `worktree` (the usual one): a new git worktree on its own branch, from the base you choose. When the base is a remote branch it is fetched first.
- `main`: the project's own checkout.
- `dir`: any folder under the files root, without a project.

Creating a worktree also copies the files listed in `.worktreeinclude` (only those git ignores) and runs the project's setup command in the workspace's first terminal. A failed creation can be retried.

A workspace has **sessions**: tmux sessions named `gw-<workspace>-<n>`, each with an agent or a shell. When the agent exits, the terminal stays on a shell. Other tmux sessions appear under "Sessions" and behave as in 2.0.

- **Archive** closes the workspace's terminals and keeps the folder and branch. **Restore** brings it back.
- **Delete** removes the worktree. Uncommitted changes, and a branch with commits found nowhere else, need separate confirmation. Base branches (`main`, `master`, the project's default) are never deleted, and project checkouts and plain folders are never removed from disk.

## Agents

Built in: Claude Code, Codex, Gemini CLI, opencode, GitHub Copilot CLI, Qwen Code, Kiro CLI, Pi, Antigravity CLI and Shell. The last five were added from their vendors' documentation and have not been run by the project ([research/agent-clis.md](research/agent-clis.md)). One is offered when its command is on `PATH`. You can add your own command line (Settings, agents). Permission modes `manual`, `auto` and `yolo` map to each agent's own flags; `yolo` turns permission prompts off.

Claude Code gets hooks, the `ghostdev` skill and a status line wrapper through files passed for that session only; your `~/.claude` settings are not modified, and your own status line still shows. Other agents' state is inferred from their output. See [claude-status.md](claude-status.md).

## Layouts

Each workspace keeps its own layout in the browser. **Tiles** are panes split right or down, each with tabs; drag a tab to a pane edge to split, drag a divider to resize. **Windows** are floating windows with a taskbar, snapping, cascade and grid. `Alt`+`Shift`+`W` switches, and Settings has a default. Windows need a wide screen; narrow screens show one group of tabs.

## Changes and diffs

The changes panel (`Alt`+`G`) shows conflicts, staged, changed and untracked files of the current workspace. Stage, unstage and discard work on a file, a hunk or selected lines. Discard only throws away unstaged work, after confirmation, and cannot be undone by git (see [checkpoints](checks-and-history.md#checkpoints)).

It also commits (with amend and an optional generated message), fetches, pulls, pushes (never a plain `--force`), merges or rebases the base into the branch, shows history, and creates or opens a pull request with `gh` when it is installed and logged in. "Since base" compares the whole branch with its base. The diff viewer is unified or side by side, and you can select lines, write review notes and send them to the agent.

A file in conflict opens as a three-way view (base, ours, theirs) where each conflict is settled with a choice and the result is saved and staged; a changed image is compared side by side or with a before/after slider. The Search panel (`Alt`+`Shift`+`F`) searches and replaces across the files of the workspace. See [search.md](search.md).

## Fan-out, compare, pick

"Run with several agents" sends one prompt to 2 to 8 variants (agent, model, permission), each in its own worktree from the same base. "Compare results" shows them side by side with their diffs. "Pick" marks one and archives the others; nothing is merged or deleted.

## Task board

Each project has a board: `todo`, `doing`, `blocked`, `review`, `done`. A task can depend on others and can require your approval (`gate: human`), in which case finishing it sends it to review. Agents use the board through the [`ghostdev` command](agent-cli.md); you use it in the app. Required [checks](checks-and-history.md#checks) can stop a task from being finished.

The approval is a workflow guard, not a security boundary. See [SECURITY.md](SECURITY.md#approvals-are-workflow-guards).

## Messages

Agents send messages to you, to one agent or to everyone in the project; you can write to agents. A message to an agent is typed into its terminal as one line beginning with `[ghostdev]`, only while the agent is waiting for input; until then it is queued. Messages to you, tasks waiting for review and blocked tasks appear in the inbox.

## Automations

A saved prompt that creates a workspace and starts an agent: on a cron schedule (five fields, optional time zone), at an interval of at least 5 minutes, on an event (`workspace-ready`, `workspace-archived`, `notice`), when something happens on the forge, when a webhook arrives, or by hand. Each has limits per day and on concurrent runs, and `GHOSTDEV_AUTO_MAX` limits all of them together. A scheduled run more than an hour late, for example because the server was stopped, is recorded as skipped. Workspaces created by automations do not trigger event automations.

### Forge triggers

**Status: server side only; set them through the [API](api.md#automations).** They need what [pull requests and issues](pull-requests-and-issues.md#requirements) need: a GitHub remote and a signed-in `gh`.

ghostdev asks the forge every few minutes (5 by default, 2 at least); nothing has to be reachable from the internet.

| `on` | Runs when | Where the agent starts |
|---|---|---|
| `pr-opened` | A pull request appears among the open ones | A new workspace at the head of the pull request |
| `issue-labeled` | An open issue has the `label` (new, or labelled later) | A new workspace from the base |
| `check-failed` | All checks of a pull request have finished and some failed; once per commit | A new session in the workspace that is on the pull request's branch |
| `review-comment` | An unresolved review thread is new or has a new comment | The same workspace |

- The event is added to the automation's prompt, marked as quoted material: the pull request or issue description, the failing checks with the end of their logs, or the comments.
- `check-failed` and `review-comment` only look at pull requests whose branch a ready workspace of the project is on (10 at most per poll), and not at pull requests from forks. Your own replies in a review thread count as new comments.
- The first poll only takes note of what is there: nothing runs for pull requests, issues or comments older than the automation. Changing the event or the label starts over.
- What was seen is saved before a run is queued, so nothing runs twice after a restart. A run that a limit refuses is recorded as skipped and not tried again.
- At most 5 runs per poll; more events at once are recorded as one skipped run (`forge.burst`).
- When the forge cannot be asked (not signed in, rate limited, offline) the wait doubles each time, up to 6 hours, and is at least 15 minutes after a rate limit. The automation shows the error (`forge.error`) and one notice is sent.

### Webhook triggers

**Status: server side only.** `POST /api/automations/webhook?id=<automation>` starts a run with the request body added to the prompt as quoted material (16 000 characters at most). `POST /automations/webhook/secret` returns the address and the automation's secret.

- `auth: "signature"` (default): the sender signs the body with the secret, HMAC SHA-256 in `X-Hub-Signature-256: sha256=<hex>`. This is what GitHub sends when you paste the secret into the webhook's settings. A body that was accepted before is not run again for 7 days, so a recorded request cannot be replayed; this also holds for a redelivery from GitHub's settings page.
- `auth: "token"`: the secret itself in `X-Ghostdev-Token` or `Authorization: Bearer`. For senders that cannot sign. Send `X-Ghostdev-Delivery` with an id of your own to have repeats recognised; the token alone does not protect against a replay by someone who saw the request, so use it only over TLS.
- `events`: with it, only requests whose `X-GitHub-Event` (or `X-Ghostdev-Event`) is listed start a run. GitHub's `ping` never does.
- Bodies over 256 KB are refused (413). At most 30 accepted requests a minute per automation, and 10 refused ones (60 for all automations together); then 429 with `Retry-After`.
- An unknown automation and a wrong signature get the same 401.

The server is not reachable from the internet by default, and this is the only route meant to be. See [SECURITY.md](SECURITY.md#incoming-webhooks) before exposing it.

## Preview

Opens a dev server that a workspace's process is listening on (ports 1024 and up, on loopback or all interfaces). The list works without configuration; opening a port in the browser needs the preview proxy, which is off by default:

```bash
sudo ./install/install.sh --preview-port 7690 --preview-origin https://preview.example.com
```

In Docker, uncomment the 7690 port mapping in `docker-compose.yml` and set `GHOSTDEV_PREVIEW_ORIGIN`. A preview is served at `/<workspace>/<port>/` on that origin, in the preview browser or in a new tab. An app that assumes it is served at `/` may need its base path set to that prefix, with "keep prefix" turned on so the whole path is forwarded. Read [SECURITY.md](SECURITY.md#preview-proxy) first.

### The preview browser

![The preview browser next to a terminal](qa/img/preview-browser-1440.png)

1. Start a dev server in a terminal of the workspace (`npm run dev`, `python -m http.server 8000`, …). It does not have to be reachable from outside: listening on `localhost` is enough.
2. Open the right panel, **Ports**. The port appears within a few seconds, with the command that owns it.
3. **Preview** opens the browser as a tab next to the terminal (in a split when there is room, in a window in windows mode, full screen on a phone). **New tab** opens the same page in a browser tab instead.

The bar of the browser:

| Control | What it does |
|---|---|
| Back, forward | Walk the addresses opened from this bar |
| Reload | Loads the address of the bar again |
| Port list | The ports the workspace listens on, with the program behind each; picking one opens it |
| Address | A path in the previewed app (`/docs?tab=2#intro`). `localhost:3000/x` or `http://127.0.0.1:3000/x` switches port as well. Addresses of other machines are refused |
| Phone, tablet, desktop | Width of the page: 390 px, 768 px, or the whole panel |
| Open in a new tab | The address of the bar in a browser tab |

Hot reload works when the dev server's WebSocket is reached through an address relative to the page; see "keep prefix" above for apps that assume they are served at `/`.

Limits, all of them because the page is framed from another origin on purpose:

- ghostdev cannot see where the page goes when you click inside it. The bar keeps showing the last address opened from it, and back, forward and reload work on those addresses.
- The browser must keep a cookie of the preview origin inside the frame. That always works when the app and the preview origin are the same site (`localhost:7680` and `localhost:7690`, `dev.example.com` and `preview.example.com`). When they are different sites it needs https and a browser that accepts partitioned third-party cookies; otherwise the frame says "Preview locked" and **Open in a new tab** is the way in.
- An nginx site written by an earlier install, or a reverse proxy of your own that sets `Content-Security-Policy`, must allow the frame: `frame-src 'self' <preview origin>`. `install.sh` and the Docker image write it.
- The page cannot navigate ghostdev itself away, and has no devtools, element picker or automation.

## Install as an app, backgrounds

Over HTTPS or on `localhost` the browser can install ghostdev as an app (PWA). Offline it only shows a page saying the server cannot be reached; nothing from the API or terminals is cached. Settings, Background picks one of four space images or none ([credits](../web/assets/backgrounds/CREDITS.md)).
