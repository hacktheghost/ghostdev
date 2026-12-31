# UI smoke test of 3.0

A walk through the 3.0 screens in a real browser, on 2026-12-28, against commit `e455407` plus the fixes listed below. It says what was seen working, what was fixed and what nobody has run yet. It is a smoke test, not a test plan: one pass per screen, mostly the main path.

## Setup

- The server (`server/index.js`) on its own port with a throwaway `HOME`, state directory and files root, `GHOSTDEV_FAKE_AGENT=1`, and a private tmux server (`TMUX_TMPDIR`).
- `config/ghostdev-ttyd` on its own port, attached to that tmux server.
- `web/` served by a small proxy that follows `install/nginx-ghostdev.conf.tmpl`: the same routes, the same Content-Security-Policy and `nosniff` headers, a 404 for a missing file. nginx itself was not used.
- Chromium 156 headless, driven over the DevTools protocol, at 1440×900 and at 390×844 (touch, mobile viewport).
- Agents: the test suite's stand-in (`server/test/fake-agent.js`), once as an agent that only prints and once registered as a custom agent with `detect: claude-hooks`, so that hooks and the status line report as Claude Code's do. **No real Claude Code, Codex, Gemini CLI or opencode session was started.** In the crew mission the agents' side (`ghostdev delegate`, `crew say`, `report`) was typed by hand with each session's own environment, because the stand-in does not run commands.
- For every step: console errors and warnings, page errors, failed requests and responses of 400 or more were recorded.

## Result per screen

`works`: seen doing what it says, with no console error, failed request or visible translation key. `fixed`: was broken, fixed in this change, seen working afterwards.

| Screen | 1440 px | 390 px | What was done |
|---|---|---|---|
| Add project | works | not run | Repository found below the files root, added from the list; focus starts in the filter |
| New workspace | works | not run | Worktree workspace with an agent and a first prompt; the agent's terminal opens and its state reaches the sidebar |
| Changes panel | works | works | Modified and untracked files listed; stage a hunk, commit, history |
| Diff viewer | works | works | Unified diff of a file, stage by hunk and by file; empty state after the commit |
| Task board | works | works | Two tasks, one needing approval and waiting for the other; move with `Shift`+arrows, card menu with `M`, editor with `Enter`, `Esc` closes |
| Crews: list and editor | works | works | Crew from the "Bug-fix pair" template, renamed, agents changed, saved |
| Crews: assign a mission | works | not run | Required field refused with a message and focus on it; mission started, lead's workspace created |
| Crews: mission view | fixed | works | Team tree, delegation, crew message, report and the activity feed followed live. The lead's card said "Last message, from fixer:" and then nothing; it now quotes the message |
| Overview | works | works | One row per workspace with agent, activity, turns, waits and cost; opens the activity of a row |
| Activity | works | works | For a hook-reporting agent: the turn, its tool calls, the permission request and how long it waited, cost and context. For any other agent: busy periods only, and the screen says so |
| Checks | works | works | Three checks defined in the form (server-side validation shown on the field, `Ctrl`+`Enter` saves), run all, output, history, the mark on the workspace row |
| Checkpoints | fixed | works | Automatic and manual checkpoints listed; compare with the files, restore all (files on disk verified), undo from the toast. The comparison stayed at "the files are the same" when files changed without an agent turn; it is now refreshed on the screen's timer |
| Agent setup (harness manager) | works | works | Project `CLAUDE.md` created, edited, saved with `Ctrl`+`S` (file on disk verified); a permission rule added to `.claude/settings.json`; history lists both writes |
| Automations | works | works | Automation with the "only by hand" trigger created and run; its workspace appears; the schedule form previews the next runs |
| Command palette | works | works | `Ctrl`+`K`, search, `Enter`; used to open activity, checks and checkpoints |
| Inbox | works | not run | Lists the session asking for permission and the finished ones |
| Server unreachable | fixed | not run | Every screen above keeps its content or shows an error with a retry button. Overview, activity, checkpoints and agent setup showed a bare "HTTP 502"; they now say that the server cannot be reached, in the user's language |
| Chat view of a session | works | works | Added after the first pass. The synthetic transcript of the server tests tied to a hook-reporting stand-in agent: turns, folded runs, a step's input, output and diff, **Changes**, usage, context notes, the states "waiting for the agent", "no record" and "agent without a chat"; a permission request docked and answered with `3` (the key reached the terminal), a message sent while working, live turns appended to the file, 3,150 steps paged back 100 at a time up to the bound of 1,500 with the view staying in place (16 ms per scroll frame), arrow keys over the steps, Spanish, the face kept across a reload |

Nothing is left as broken and open in `web/`.

Other observations in the same pass:

- Translation keys: every literal key passed to `t()` in `web/js` and every `data-i18n` attribute in `index.html` exists in a table (2411 keys checked by a script). The whole walk was repeated in Spanish with no key showing. Portuguese and French were not looked at on screen.
- Keyboard: the lists in these screens are buttons, forms put focus on their first field, dialogs close with `Esc`, and focus is visible (outline, or border and shadow on fields). The mission view was walked with `Tab` from the header to the feed.
- At 390 px no control of these screens ends up outside the viewport.

## Fixes

| File | Change |
|---|---|
| `web/js/orch/crews/model.js`, `cards.js` | `messagePreview`: the card of a member shows the first line of the latest message to it, clipped, with the full text as its title. Test in `web/js/orch/test/crews.test.js` |
| `web/js/insight/checkpoints.js` | The periodic refresh also asks for the comparison of the selected checkpoint, and repaints only when the answer differs, so focus and scroll stay. With live updates connected this runs every 30 s, otherwise every 6 s. There is no test directory for `web/js/insight` |
| `web/js/core/api.js` | A 502, 503 or 504 without the server's JSON reads as "Cannot reach the server." instead of "HTTP 502" |

## Seen, and not a fault of the interface

- A report that reaches the lead reads in English whatever the interface language (`"fixer" finished task … Review, then: …`). That text is written by the server for the agent that receives it.
- With the stand-in agent, a workspace went back to "Needs permission" after the question had been answered: the answered prompt stays on its screen and the screen classifier reads it. Claude Code redraws its screen, so this was not pursued.
- Panel tabs (task board, crews, checks…) are not restored after a reload; terminal tabs are.
- While the server is unreachable, the checks screen keeps "Loading…" on each check until it is back.

## Not run

- Any real agent, and so: real hook traffic, real permission prompts, the skill given to agents.
- Chat view: a real Claude Code transcript and its real dialogs (the keys a card sends are from the documentation), questions and plans pending (only a permission request was), redirecting a turn with `Ctrl`+`Enter`, the "record deleted" and "version not understood" states, a transcript that is replaced after `/clear`, Portuguese and French.
- Crews: approving or denying delegation requests, helpers (`spawn`), stopping a mission, the review gate, pausing and deleting a crew, the limits.
- Checks: the "after each turn" and "before a task is marked done" triggers from the interface, the override on the task board, "tell the agent when a check fails", editing and deleting a check.
- Checkpoints: restoring only some files, the secrets option, restoring while an agent works.
- Agent setup: skills, subagents, commands, rules, hooks, MCP servers, trash and restoring from history, your own `~/.claude` (read-only in this setup because the home directory was outside the files root).
- Automations: the schedule, interval and event triggers firing, limits, run history, editing.
- Fan-out and compare, preview of dev servers, the file panel, floating windows, messages between agents and the user, pull requests, push and pull (the test repository has no remote).
- Add project and new workspace at 390 px (the project and the first workspace were created at 1440 px).
- Firefox, Safari, real phones and tablets, screen readers, nginx itself, the Docker image.

## Screenshots

At 1440 px, reduced:

| | |
|---|---|
| ![Task board](img/board.png) | ![Mission view of a crew](img/mission.png) |
| ![Checks with output](img/checks.png) | ![Checkpoints compared with the files](img/checkpoints.png) |
| ![Activity of a hook-reporting agent](img/activity.png) | ![Agent setup editing CLAUDE.md](img/harness.png) |
| ![Chat view with a permission request](img/chat.png) | ![Chat view at 390 px](img/chat-390.png) |

At 390 px: mission, checks, a checkpoint's changes, agent setup's editor.

![Four screens at 390 px](img/narrow-390.png)
