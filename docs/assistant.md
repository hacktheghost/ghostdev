# Ghost, the assistant

Ghost is one agent the user talks to about everything else: what the agents are doing, what waits for an answer, and "start a task in that project". It is a floating, animated mascot that is always on screen, and a panel with a conversation, quick questions and voice.

Ghost is **not a model integration**. ghostdev calls no model and holds no API key. Ghost is a session of one of the agent CLIs already installed (Claude Code by default when it is there), started in a folder of its own, with the `ghostdev` command and a capability no other session has: it can see and address every workspace.

What was looked at in a browser, and what was not, is in [qa/assistant.md](qa/assistant.md).

## What it costs, and when

- Nothing exists until the user sends Ghost a first message (or starts listening and sends what was said). Opening the panel starts nothing.
- From then on Ghost is an ordinary agent session: what it does counts against the usage of the agent it runs on. The panel says so before the first message.
- Starting it sends no prompt. Its instructions are files in its home folder, so an agent that was started and never spoken to has spent nothing.
- It can be turned off entirely (settings, or `POST /assistant/settings {"enabled": false}`): the session ends, the button disappears, and every `ghostdev assistant` call is refused.

## The session

| | |
|---|---|
| Home | `<state dir>/assistant/home` (mode 0700), not a git repository and not under the files root |
| Instructions | `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` in the home, the same text, rewritten at every start: who Ghost is, its commands, its rules |
| Agent | The one chosen in the settings; otherwise the first installed of Claude Code, Antigravity, Codex, Gemini CLI, opencode, Copilot, Qwen, Kiro, pi, then any other |
| One per installation | A hidden workspace with the role `assistant`. It is not in `GET /workspaces`, sends no `workspace` events and cannot be created, renamed into or changed through any route |
| Restart | "Restart Ghost" resumes the agent's conversation where the agent can (`--continue`, or `--resume <id>` for Claude Code); "New conversation" starts clean |
| After a server restart | The tmux session is still there and is picked up again |
| After a reboot | Ghost is listed with the sessions to restore ([sessions lost in a reboot](api.md#sessions-that-can-be-resumed)); the next message starts it and resumes the conversation. If the agent ends at once because it has nothing to resume, it is started plain (`GHOSTDEV_ASSISTANT_RESUME_MS`, 6000 ms by default) |
| Trust dialog | Claude Code asks once whether it trusts a folder it has not seen. In Ghost's home that question appears in its terminal: "Show Ghost's terminal" in the panel's menu opens it |

The conversation in the panel is the [chat view](chat.md) bound to Ghost's session, so it exists for the agents the chat view can read (Claude Code and Antigravity). With another agent Ghost still works, but its replies show in its terminal only; the panel says so and offers the terminal.

## What Ghost can do

Ghost's session has the `ghostdev` command like every agent session, plus `ghostdev assistant` ([agent-cli.md](agent-cli.md#ghost-the-assistant)):

| Command | Effect |
|---|---|
| `ghostdev assistant overview` | Every project, workspace and session with its state, what waits for the user, the newest notices |
| `ghostdev assistant inbox [--unread]` | What agents wrote to the user, in every project |
| `ghostdev assistant peek <workspace\|session> [--lines N]` | The last lines of an agent's terminal, with secrets redacted |
| `ghostdev assistant open <project> <PROMPT>` | A new workspace in a project, with an agent started on the prompt |
| `ghostdev assistant start <workspace> [PROMPT]` | One more agent session in a workspace |
| `ghostdev msg send <workspace> <TEXT>` | A message to the agent of any workspace, in any project, delivered when it is idle and marked as coming from Ghost on the user's behalf |
| `ghostdev assistant kill <session>` | **Asks the user** to end a session |
| `ghostdev assistant archive <workspace>` | **Asks the user** to archive a workspace |

### Nothing destructive without the user

`kill` and `archive` do nothing by themselves. Each creates a request that appears in Ghost's panel as a card ("Ghost asks for your permission") and in the inbox. Only the user's answer in the browser (`POST /assistant/confirm`) performs it; an agent token cannot call that route. The command waits for the answer (240 s by default, `--timeout`), exits 0 only when the user allowed it, and the request expires after 10 minutes (`GHOSTDEV_ASSISTANT_CONFIRM_MS`). At most 10 requests wait at once. Ghost cannot ask to end its own session or archive its own home.

Everything else Ghost could do to another agent's work goes through that agent: Ghost's instructions tell it not to edit the user's projects, not to answer other agents' permission dialogs, and not to end or delete anything another way. Those are instructions to a language model, not enforcement: see [SECURITY.md](SECURITY.md#ghost-the-assistant) for what is enforced and what is not.

## The capability

- The server knows a session by the agent token it was started with. A token of a session in the workspace with the role `assistant` has the capability; no other token has it, and no request can give a workspace that role.
- The routes under `/api/agent/assistant/` answer 403 `agent.capability` to every other agent token, and 401 without one.
- `ghostdev msg send` from Ghost may address any workspace by id or by a name only one has; from any other session it reaches the same project only, as before.
- With Claude Code, Ghost's session gets allow rules for `ghostdev assistant`, `ghostdev msg send` and `ghostdev notify`, so that looking around does not stop at a permission prompt. Nothing else is pre-approved.

Tests: `server/test/assistant.test.js`.

## The interface

- **The button.** Bottom right on a desktop; on a phone, above the key bar and the safe area. Tap or click opens the panel; drag moves it along either edge (it docks at the nearer one and remembers where); hold it to talk without opening anything. A badge counts what waits for the user in every session, plus Ghost's own requests. `Alt`+`J` opens and closes the panel, and the command palette has "Ghost: open the assistant", "Ghost: talk" and "Ghost: what needs me?".
- **It keeps off the controls.** The button is never left on something you can press. If a control is at its place (a panel opened, a list scrolled), it stays where it is when that is free, or slides to the nearest free place along an edge of the window or of the middle column, and goes back when it can. Without room it shrinks from 60 to 44 px, and if that does not fit either it steps aside until there is room; `Alt`+`J`, the command palette and, on a phone, "Ghost" in the menu of the top bar still open it. Only something larger than 200 px both ways, such as an editor or a terminal, may be under it. The page in the preview browser is of another origin, so what is in it is not seen. `controlsIn` in `avoid.js` finds the controls and `freeSpot` in `model.js` the place; `scripts/ui-reach-check.mjs` checks it.
- **The panel.** A sheet at the side on a desktop, the whole screen on a phone. From the top: what Ghost is doing; what waits for the user in other sessions, each with "Go there"; Ghost's requests with Allow and Don't allow; the conversation; quick questions ("What needs me?", "Status of everything", "Start a task…", which puts the start of a sentence in the message box); the message box. `Escape` closes it.
- **The menu.** New conversation, restart, stop, Ghost's terminal, move the button to the other side, settings.
- **Settings > Ghost, the assistant**: on or off, the agent, what happens after speaking, reading replies aloud, the microphone level.

### The mascot

The ghost of the mark, as one inline SVG moved by CSS (`web/js/assistant/mascot.js`, `web/css/assistant.css`): no library, no image, no script-driven frames. Its pose is `data-state` on the mascot, on the button (`#ghost-fab`), on the panel and on `<html data-ghost>`:

| Pose | When | What it looks like |
|---|---|---|
| `idle` | Nothing to say | Floats, blinks |
| `listening` | The recognizer is on | Leans in, rings spread; the inner ring follows the voice |
| `thinking` | Starting, or its agent is working | Looks up, three dots rise |
| `speaking` | A piece of a reply arrived in the last 2.6 s, or a reply is being read aloud | The mouth moves, the glow breathes |
| `needs-you` | Something waits for the user | Wide eyes, amber light, a hop, a mark (the count is on the button) |
| `error` | It could not start, or its agent's turn failed | Crossed eyes, a shiver |
| `offline` | The server cannot be reached | Grey, eyes shut, a struck circle |
| `asleep` | Turned off | Grey, eyes shut |

Agents do not stream their words to ghostdev, so "speaking" is not lip-sync with text: it marks the moment a reply arrives. With `prefers-reduced-motion: reduce` every animation and transition of the mascot, the button and the panel is off; the poses remain as still pictures.

## Voice

Voice is the browser's own, in both directions. ghostdev has no speech service, no key for one, and no route that accepts audio.

- **Speaking to Ghost.** Hold the button (or the microphone in the panel) and speak, let go to send; or tap the microphone to start and again to stop. The words appear as they are recognized. After letting go there are 3.5 seconds with "Undo" and "Send now": undo puts the text in the message box instead. With "Review first" in the settings the text always goes to the message box and nothing is sent until the user sends it.
- **Language.** The interface's language, or the one chosen in the [dictation](dictation.md) box (the same setting).
- **Ghost speaking.** Off by default. With "Read replies aloud" on, the final answer of a turn is read with `speechSynthesis`: only the last thing said after the last tool call, without code blocks, tables, links' addresses and markdown marks, cut at a sentence near 900 characters. It stops when the user taps anywhere, starts to talk, or turns it off.
- **The microphone level.** The ring around the listening mascot follows the words the recognizer reports. On a desktop with a mouse, and only when the page already has the microphone permission, it follows the real level instead: the page opens the microphone a second time, measures loudness in the page and keeps nothing. This never asks for a permission of its own, is off on touch devices (a second reader can take the microphone away from the recognizer there) and can be turned off in the settings.
- **Without the Web Speech API** (Firefox, some embedded browsers) the voice controls are not shown and the panel says why. Typing works everywhere.

**Where the audio goes.** The Web Speech API belongs to the browser. Chrome, Edge and Safari may send the audio to their vendor's speech service to recognize it; ghostdev cannot change that and cannot see it. What ghostdev's server receives is the recognized text, as a message typed to Ghost's session.

## API

For the browser (needs the `X-Ghostdev: 1` header on `POST`, like every route):

| Route | Effect |
|---|---|
| `GET /assistant` | `{ enabled, opened, state, name, agent, agentUsed, permission, model, workspaceId, session, restartNeeded, error, confirmations }`. `state` is `disabled`, `unopened`, `starting`, `running` or `stopped` |
| `POST /assistant/open` | Starts Ghost if it is not running (resuming its conversation when there was one) |
| `POST /assistant/restart` `{ fresh }` | Ends and starts it; `fresh: true` forgets the conversation |
| `POST /assistant/stop` | Ends its session |
| `POST /assistant/settings` `{ enabled, agent, permission, model }` | Any subset. `agent: null` is "the first one installed" |
| `POST /assistant/confirm` `{ id, approve }` | The user's answer to a request of Ghost |

Every change is announced as the `assistant` event on `/events`, with the same object as `GET /assistant`.

For Ghost's session only (agent token of the assistant; see [api.md](api.md#ghost-the-assistant)): `GET /agent/assistant/overview`, `GET /agent/assistant/peek`, `GET /agent/assistant/messages`, `POST /agent/assistant/open`, `POST /agent/assistant/start`, `POST /agent/assistant/kill`, `POST /agent/assistant/archive`, `GET /agent/assistant/confirm`.

## Files

| | |
|---|---|
| `server/modules/assistant.js`, `server/modules/assistant/brief.js` | The module: lifecycle, routes, requests that need the user, the instructions |
| `server/lib/agent-access.js`, `server/lib/workspaces.js`, `server/lib/modules.js` | The role, the capability check, `assistantRoute` |
| `bin/ghostdev` | `ghostdev assistant …` |
| `web/js/assistant/` | `model.js` (rules, tested under node), `mascot.js`, `avoid.js`, `voice.js`, `data.js`, `index.js`, `i18n.js` |
| `web/css/assistant.css` | The poses and the panel |
| `scripts/ui-assistant-check.mjs` | The browser check |
