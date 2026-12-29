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

## Fan-out, compare, pick

"Run with several agents" sends one prompt to 2 to 8 variants (agent, model, permission), each in its own worktree from the same base. "Compare results" shows them side by side with their diffs. "Pick" marks one and archives the others; nothing is merged or deleted.

## Task board

Each project has a board: `todo`, `doing`, `blocked`, `review`, `done`. A task can depend on others and can require your approval (`gate: human`), in which case finishing it sends it to review. Agents use the board through the [`ghostdev` command](agent-cli.md); you use it in the app. Required [checks](checks-and-history.md#checks) can stop a task from being finished.

The approval is a workflow guard, not a security boundary. See [SECURITY.md](SECURITY.md#approvals-are-workflow-guards).

## Messages

Agents send messages to you, to one agent or to everyone in the project; you can write to agents. A message to an agent is typed into its terminal as one line beginning with `[ghostdev]`, only while the agent is waiting for input; until then it is queued. Messages to you, tasks waiting for review and blocked tasks appear in the inbox.

## Automations

A saved prompt that creates a workspace and starts an agent: on a cron schedule (five fields, optional time zone), at an interval of at least 5 minutes, on an event (`workspace-ready`, `workspace-archived`, `notice`) or by hand. Each has limits per day and on concurrent runs, and `GHOSTDEV_AUTO_MAX` limits all of them together. A scheduled run more than an hour late, for example because the server was stopped, is recorded as skipped. Workspaces created by automations do not trigger event automations.

## Preview

Opens a dev server that a workspace's process is listening on (ports 1024 and up, on loopback or all interfaces). The list works without configuration; opening a port in the browser needs the preview proxy, which is off by default:

```bash
sudo ./install/install.sh --preview-port 7690 --preview-origin https://preview.example.com
```

In Docker, uncomment the 7690 port mapping in `docker-compose.yml` and set `GHOSTDEV_PREVIEW_ORIGIN`. The preview opens in a new window at `/<workspace>/<port>/` on that origin. An app that assumes it is served at `/` may need its base path set to that prefix, with "keep prefix" turned on so the whole path is forwarded. Read [SECURITY.md](SECURITY.md#preview-proxy) first.

## Install as an app, backgrounds

Over HTTPS or on `localhost` the browser can install ghostdev as an app (PWA). Offline it only shows a page saying the server cannot be reached; nothing from the API or terminals is cached. Settings, Background picks one of four space images or none ([credits](../web/assets/backgrounds/CREDITS.md)).
