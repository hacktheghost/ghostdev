# Sessions after a restart, and agents asleep

Terminals live in tmux, or in the desktop app's session host on Windows. A reboot ends both, and every session with them. ghostdev keeps a small record of each session under its state directory (workspace or folder, agent, permission mode, model, account, the id of the conversation when it is known), and offers to start them again.

## What you see

- The tabs stay where they were, in tiles and in windows, and say **Stopped by a restart**, what **Resume** will do, and **Forget**. The sidebar marks the workspaces and loose sessions concerned.
- A notice offers **Resume all**. **Later** closes it; the offer stays in the tabs, also after another restart of the server, until it is answered.
- A resumed session takes the place of the old one: same pane or window, same position, terminal or chat view as before. Its tmux name is new for workspace sessions (names are never reused) and the same for loose ones.
- The arrangement of tabs is stored per browser, as always: another browser shows the same sessions in its own layout.

The same happens when tmux or the session host ends while the server keeps running (a crash, `tmux kill-server`). A session that ended by itself, or that you closed, is not offered: its terminal says "This session has ended".

## How each one comes back

The agent starts in the same folder with the same permission mode, model and account. The first prompt is not sent again. Only the resume option of its own CLI is used; ghostdev does not read the CLIs' credentials.

| Agent | Command line | Continues |
|---|---|---|
| Claude Code | `claude --resume <id>` | that conversation. `--continue` when the id is not known. A session in which nothing was ever said starts empty, because there is nothing to resume |
| Codex | `codex resume <id>` | that conversation. `resume --last` when the id is not known |
| Antigravity CLI | `agy --conversation <id>` | that conversation. `--continue` when the id is not known |
| Gemini CLI | `gemini --resume latest` | the latest one of the folder |
| opencode, GitHub Copilot CLI, Qwen Code, Pi | `--continue` | the latest one of the folder |
| Kiro CLI | `kiro-cli chat --resume` | the latest one of the folder |
| Your own agents | their `resumeArgs` | what that does. Without `resumeArgs` it starts empty, and the tab says so |
| Shell | | nothing: a new shell in the folder the old one was last in. Commands are not run again |

Where the ids come from: Claude Code reports its own through its hooks. For Codex and Antigravity ghostdev reads it from the session records those CLIs keep, the same files that tell it what the agent is doing: they offer no option that prints the id of a running session.

Sources: `--help` of Claude Code 2.1.358, Antigravity CLI 1.6.6 and Qwen Code 0.34.0; for the others the documentation cited in [research/agent-clis.md](research/agent-clis.md). The tests start stand-ins and compare the command lines (`server/test/resume.test.js`); resuming with the real CLIs has not been tried.

## What is not offered

- Sessions closed from ghostdev, and those whose agent had already ended (an exit status other than 129, 137 or 143, which are those of a shutdown).
- Sessions closed in tmux or the session host itself while the server was not running.
- Sessions of a workspace that is archived, deleted or not ready, or whose crew missions are all over.
- With agents that can only continue the latest conversation of a folder: more than one session per workspace (the latest comes back), and any once that agent was started there again.
- Terminals ghostdev opened to sign in or to install an agent.
- What was on the screen: the scrollback of a terminal is lost.
- Sessions of other machines shown in this page. Open that machine's own ghostdev.

## Resume everything when the server starts

Off by default: *Settings > Agents and accounts*. Continuing a conversation can use the limits of your plan. Loose sessions whose name does not begin with `g-` (made outside ghostdev) are still only offered, since your own scripts may be about to create them.

`GHOSTDEV_RESTORE_SESSIONS=auto` or `off` in the configuration decides instead of the setting, which is then shown but cannot be changed. With `off`, sessions that a restart ended are forgotten.

## Putting idle agents to sleep

Off by default: *Settings > Agents and accounts > Put idle agents to sleep*, after 15 minutes to a day. The agent's process and its session end, the tab says **Asleep**, and Resume continues the conversation as after a restart. Sleeping agents are not woken by the setting above, nor forgotten by the notice.

An agent is only put to sleep when all of this is certain:

- it is Claude Code or Codex: they can be told which conversation to continue, and ghostdev can read whether something is typed and not sent. The others stay awake;
- its conversation is known and has something in it;
- it is at its prompt and has printed nothing for that long; it has not asked anything, does not wait for files, did not stop at a usage limit and left no command running in the background;
- its session has one window and one pane, and nobody has it on the screen;
- its workspace is not part of a crew mission under way, has no message on its way to it, and is not the assistant's.

## Windows

The same, with the session host in place of tmux. The host does not keep sessions when it ends, so quitting it from the desktop app counts as a restart. Its start time is taken from the file it writes when it starts (`host.json`). The folder of a shell is known only when the shell reports it (PowerShell, cmd and Git Bash do, through ghostdev's prompt hook); otherwise it opens in the workspace's folder, or in your home. All of this was tested with the session host on Linux, not on Windows.
