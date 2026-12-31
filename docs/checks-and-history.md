# Checks, checkpoints and timeline

**Status: the server side of all three is complete and each has a screen**, opened from the command palette or a workspace's menu (the overview also from the sidebar). Seen working in a browser with a stand-in agent: defining and running checks with their output and history; saving a checkpoint, comparing it with the files, restoring all of it and undoing; a workspace's activity and the project overview. Not run from the interface: the automatic check triggers, restoring only some files, the secrets option. Details: [qa/ui-smoke-v3.md](qa/ui-smoke-v3.md). Checks also have [agent commands](agent-cli.md#checks), and the app's task board tells you when a check blocks a task and lets you finish it anyway.

## Checks

A check is a command that says whether the work is done, such as the tests. Each project has up to 20. They are set through the API, never read from the repository.

| Field | Default | Meaning |
|---|---|---|
| `name`, `command` | | The command runs with `bash -c` in the workspace folder, after a login shell |
| `timeoutSec` | 300 (max 3600) | |
| `when` | `manual` | `manual`, `onStop` (after a turn, if the code changed) or `beforeDone` |
| `required` | `false` | Must pass before a task counts as done |

When the command ends, is cancelled or runs out of time, the processes it started are ended too, those in the background included: a check cannot leave a server running. On Linux and macOS that is its process group, so a program that makes a session of its own (`setsid`) stays. On Windows with the desktop application it is everything the command started, build daemons too. **On Windows with the server run by Node alone it is not complete**: cancelling and the time limit end what still hangs from the shell, and what a finished shell left in the background goes on running. Setting [`GHOSTDEV_HOST_BIN`](configuration.md) to a `ghostdev-host.exe` closes that gap.

A task cannot be marked done while a required check is failing, still running or has not run on the current code. `beforeDone` checks that are required and have not run are part of that gate. You can force it from the app; an agent cannot through `ghostdev`. This is a workflow guard, not a security boundary.

With the project's `feedback` setting on, the end of a failing run's output is typed into the agent's terminal, at most five times in a row. Output is kept as a tail of 16 KB; runs are kept 14 days, 20 per check and 200 per workspace.

## Checkpoints

A checkpoint is a snapshot of a workspace's work tree: at the start of each turn (Claude Code hooks), when an agent without hooks goes quiet, or on demand. You can list them, diff one against the present or another, and restore all files or some.

- Stored as commits under `refs/ghostdev/checkpoints/<workspace>/<n>`. Your branch, index and stash are not touched. **`git push --mirror` would publish these refs**, including untracked files. See [SECURITY.md](SECURITY.md#secrets).
- Ignored files are never saved or touched. Untracked files over 20 MB and nested repositories are left out, and so are untracked files that look like secrets: `.env`, `.env.*` (not `.env.example`, `.sample`, `.template`, `.dist`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `credentials.json`, and secret-looking names listed in the project's `.worktreeinclude`. A project can opt in to saving them (`POST /api/checkpoints/settings {project, includeSecrets}`). Each checkpoint says how many files it left out.
- Only workspaces that are the root of a git work tree. The newest 50 per workspace, for 14 days. Deleting a workspace deletes its checkpoints.
- A restore first saves the present state and returns its number as `undo`. It is refused while the agent is working, or during a merge, rebase, cherry-pick or revert, unless forced.

Checkpoints are not a backup: they live in the same repository.

## Timeline

What happened in each workspace: turns with their prompts, tool calls, permission requests and how long they waited for you, subagents, context and cost. It comes from Claude Code hooks and the status line; other agents only show busy and quiet periods. It also gives a summary per workspace and an overview per project.

File contents and tool output are not stored. Command summaries and prompts are redacted by patterns, which can miss secrets. Entries are kept 14 days, up to 4000 per workspace.
