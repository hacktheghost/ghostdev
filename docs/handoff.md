# Handing work between agents

A task under way can change hands, and one agent can check another's work, inside the same workspace. Every way in is in the menu of a terminal tab and in the command palette.

## Continue with another agent

*Continue with another agent…* opens a dialog with the installed agents (what is known of their limits, the one with most room suggested), a model, the permission mode and the **brief**. The brief is written by the server, not by a model: the user's own messages, files changed since the base, commands run with their outcome, the last message, the open to-do list. When the agent keeps no conversation ghostdev can read, it is made from git and the terminal, and you are asked to describe the task. Read it and edit it: nothing is sent before you press the button.

The text is saved as `.ghostdev/handoff/<id>.md` in the workspace, which git is told to ignore through `.git/info/exclude`, and the new agent is told to read it. It goes to that agent's provider. What looks like a secret is replaced, but only known shapes are recognized.

The first session stays open. Both work in the same folder, so leave it idle. Messages to the workspace go to the agent that took over, and the workspace shows its state.

## Ask another agent to review

*Ask another agent to review…* starts a second agent with the task, the changes and the first agent's last message. A notice over the terminal says how it goes; *Open the review* shows it beside the work and its files. *Send to …* gives the text, which you can edit first, to the first agent as soon as it is idle at its prompt. The reviewer is told to change nothing: that is an instruction, not a lock.

## When a limit is reached

A session whose agent reports that its account ran out shows a notice with *Continue with another agent*: the same dialog, with agents of the same exhausted account last. When only one model is out (Fable, say), the notice names it and its agent is not ranked down: choose another model for it. Claude Code and Codex report it. For other agents use the menu.

## Model of a running session

*Change model…* uses what each CLI documents. Claude Code takes `/model NAME`, and **also keeps it as the default of new sessions**. Codex, Antigravity and opencode open their own picker in the terminal. For the others the entry is disabled and says so. It is refused unless the agent is at its prompt with nothing typed.

## Models

Every model field offers the agent's models with context size and the share of the limit already used, marks a model whose limit is reached with its reset, and takes any other name. The list is the CLI's own where it can print one without a prompt; otherwise a table in `server/lib/models.js` with the date it was last checked. `GHOSTDEV_AGENT_MODELS=off` always uses the table.

## API

| Endpoint | Query or body | Notes |
|---|---|---|
| `GET /handoff/options` | `s` | Who can take over: `{ s, ws, agent, name, model, limit, state, change, changeSaved, agents: [{ id, name, provider, same, superseded, readable, builtin, quota }], suggested }` |
| `GET /handoff/draft` | `s`, `kind`: `continue` or `review` | `{ s, kind, from, text, source, files }`; `source` is `conversation` or `terminal` |
| `POST /handoff/start` | `{ s, kind, agent, model?, permission?, text }` | Starts the agent; answers the record |
| `GET /handoff/list` | `ws?` | Records, newest first |
| `GET /handoff/get` | `id` | A record with both sessions, the review and the files |
| `POST /handoff/feed`, `/unfeed` | `{ id, text }`, `{ id }` | Send the review to the first agent once idle; take it back while it waits |
| `POST /handoff/model` | `{ s, model? }` | `{ ok, menu, saved }` |
| `POST /handoff/remove` | `{ id }` | Forgets the record; stops nothing |

Events: `handoff` (a record), `handoff-removed` (`{ id }`). Error codes: `handoff.notFound`, `noAgent`, `kind`, `notReview`, `feeding`, `fed`, `noModelSwitch`, `modelBusy`.

`scripts/ui-interop-check.mjs` walks through all of it in a browser with two stand-in agents.
