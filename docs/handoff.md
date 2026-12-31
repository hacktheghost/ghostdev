# Handing work between agents

A task under way can change hands, and one agent can check another's work, inside the same workspace. Every way in is in the menu of a terminal tab and in the command palette.

## Continue with another agent

*Continue with another agent…* opens a dialog with the installed agents (what is known of their limits, the one with most room suggested), a model, the permission mode and the **brief**. The brief is written by the server, not by a model: the user's own messages, files changed since the base, commands run with their outcome, the last message, the open to-do list. When the agent keeps no conversation ghostdev can read, it is made from git and the terminal, and you are asked to describe the task. Read it and edit it: nothing is sent before you press the button.

The text is saved as `.ghostdev/handoff/<id>.md` in the workspace, which git is told to ignore through `.git/info/exclude`, and the new agent is told to read it. It goes to that agent's provider. What looks like a secret is replaced, but only known shapes are recognized.

The first session stays open. Both work in the same folder, so leave it idle. Messages to the workspace go to the agent that took over, and the workspace shows its state.

## Ask another agent to review

*Ask another agent to review…* starts a second agent with the task, the changes and the first agent's last message. A notice over the terminal says how it goes; *Open the review* shows it beside the work and its files. *Send to …* gives the text, which you can edit first, to the first agent as soon as it is idle at its prompt.

The reviewer is told to change nothing, and starts **read only** unless you choose another permission mode:

| Agent | How it starts | What can still write |
|---|---|---|
| Claude Code | without its editing tools (`--disallowedTools Edit,Write,NotebookEdit`), asking before commands | a command you, or a rule in your settings, allow; an MCP tool |
| Codex | in its read-only sandbox | a command you allow to leave it |
| Pi | with its reading tools only (`--tools read,grep,find,ls`); it runs no checks | nothing of its own |
| Antigravity, GitHub Copilot, Gemini, Qwen Code | in their plan mode | what that mode allows |
| opencode, Kiro, and your own agents that run none of the above | no such mode: told only, and in the mode that asks where they have one | anything you allow |

Whatever the mode, the server compares the repository before and after each turn of the reviewer: the content of every file git does not ignore, the commit, the branch and the index. If something changed, the dialog lists it above the review, before you send it. It cannot say who did it: you and the first agent share the folder. Ignored files are not looked at, and outside a git repository, or with more than 2000 changed files, the dialog says that it could not be checked. The comparison ends when the review is sent back.

## When a limit is reached

A session whose agent reports that its account ran out shows a notice with *Continue with another agent*: the same dialog, with agents of the same exhausted account last. When only one model is out (Fable, say), the notice names it and its agent is not ranked down: choose another model for it. Claude Code and Codex report it. For other agents use the menu.

## Model of a running session

*Change model…* uses what each CLI documents. Claude Code and Qwen Code take `/model NAME`, and **also keep it as the default of new sessions**. Codex, Antigravity and opencode open their own picker in the terminal. For the others the entry is disabled and says so. It is refused unless the agent is at its prompt with nothing typed.

## Models

Every model field offers the agent's models with context size and the share of the limit already used, marks a model whose limit is reached with its reset, and takes any other name. Under each name is what is known of it: largest answer, images, tools, thinking levels, speed, API price and which limit it draws on ([matrix](qa/agent-parity.md#models-and-what-they-can-do)). The list is the CLI's own where it gives one without a prompt (Claude Code, Codex, Antigravity, opencode, Qwen Code); otherwise a table in `server/lib/model-facts.js` with the date it was last checked. `GHOSTDEV_AGENT_MODELS=off` always uses the table.

## API

| Endpoint | Query or body | Notes |
|---|---|---|
| `GET /handoff/options` | `s` | Who can take over: `{ s, ws, agent, name, model, limit, state, change, changeSaved, agents: [{ id, name, provider, same, superseded, readable, builtin, quota }], suggested }` |
| `GET /handoff/draft` | `s`, `kind`: `continue` or `review` | `{ s, kind, from, text, source, files }`; `source` is `conversation` or `terminal` |
| `POST /handoff/start` | `{ s, kind, agent, model?, permission?, text }` | Starts the agent; answers the record. `permission` can also be `readonly` (agents with the capability `readOnly`), the default of a review; without it `manual` where there is one |
| `GET /handoff/list` | `ws?` | Records, newest first |
| `GET /handoff/get` | `id` | A record with both sessions, the review and the files. `changed`, for a review: `null` until its first turn ended, `{ files: [{ path, kind }], head, staged }` (`kind`: `added`, `modified` or `deleted`), or `{ unknown: true }` |
| `POST /handoff/feed`, `/unfeed` | `{ id, text }`, `{ id }` | Send the review to the first agent once idle; take it back while it waits |
| `POST /handoff/model` | `{ s, model? }` | `{ ok, menu, saved }` |
| `POST /handoff/remove` | `{ id }` | Forgets the record; stops nothing |

Events: `handoff` (a record), `handoff-removed` (`{ id }`). Error codes: `handoff.notFound`, `noAgent`, `kind`, `notReview`, `feeding`, `fed`, `noModelSwitch`, `modelBusy`.

`scripts/ui-interop-check.mjs` walks through all of it in a browser with two stand-in agents.
