# The MCP hub

MCP servers written down once, in ghostdev, for every agent. ghostdev runs each server and gives its tools to the sessions of the projects you choose, in whatever worktree they work and whichever CLI or model provider they use. No CLI's configuration holds a command, an address or a key.

## Using it

Settings, **MCP servers** (the Owner only). A server is a program of this machine (command, arguments, variables) or an address (streamable HTTP, with headers). Then choose:

- **Projects**: none at first, so nobody has it until you say who. All of them, or some.
- **Tools that change things**: *ask me every time* (the default), *never* (they are not offered) or *without asking*.

Values of variables and headers are kept in ghostdev's state file and never sent back to the interface. A session gets the hub when it **starts**, if a server is open to its project by then. Servers added later reach the sessions that already have it, when their CLI lists its tools again.

## How each agent gets it

| Agent | How |
|---|---|
| Claude Code, Qwen Code, and every model provider that runs in them (DeepSeek, Kimi...) | `--mcp-config` with a file of the session's launch folder (mode 0600, as its token). It names one server, `ghostdev`, at `POST /agent/mcp`: no process for each session |
| Antigravity CLI | It takes no MCP server for one session. The button *Connect Antigravity* adds one entry, `ghostdev mcp`, with its own `agy mcp add`. Outside a ghostdev session that command offers no tools |
| Any other CLI | A stdio MCP server with the command `ghostdev mcp` |

Seen working on 2026-12-30 with the real Claude Code, Qwen Code and Antigravity CLI. A model provider was not tried.

A tool is called `<server>__<tool>`; one whose name would pass 64 characters is left out.

## ghostdev's own tools

The server `ghostdev` also has what the [`ghostdev` command](agent-cli.md#what-each-agent-knows-from-the-start) does, as tools without `__` in their name: `crew_propose`, `ask_user`, `browser_open`... Every session has them, also when you wrote no MCP server. They are made from `server/data/capabilities.json` and call the routes of the command with the session's token, so approvals, limits and refusals are the same. `GHOSTDEV_AGENT_TOOLS=off` leaves them out.

## Changes wait for the user

A tool only reads when its server says so (`annotations.readOnlyHint: true`); one that says nothing is taken to change things. A call to one of those waits: a card over the session, a notice (and so Telegram and push), and a dialog with what the agent wrote. A yes is good once, for that very call. If the call gives up waiting (nine minutes), the agent is told in its terminal when you answer, and makes the same call again.

A server can show what it would do before it is asked for. In the tool's definition:

```json
"_meta": { "ghostdev/approval": { "preview": { "confirm": false }, "approved": { "confirm": true } } }
```

The hub calls it with `preview` (it must change nothing) and shows the answer in the dialog; after a yes it calls it with `approved`. Those arguments are taken out of what agents see, and a call that fills them in is refused.

## For who writes a server

One process for each server and workspace, started at its first call and ended after five idle minutes (24 at most). It runs in the workspace's folder with `PATH`, `HOME` and the like, the variables you gave it, `GHOSTDEV_WS` (who calls, for its log) and `GHOSTDEV_MCP_HUB=1`. One more, without `GHOSTDEV_WS`, lists the tools. Only tools go through: no resources, prompts, elicitation or sign-in with OAuth. A server that confirms its changes by elicitation, or keeps a plan in memory between two calls, is best opened with *never*: its tools that read work, and its changes are made elsewhere.

## What it does not do

- **It is not a wall against an agent with a shell.** Agents run as the server's user: one that sets out to can read the state file or, with the sign-in off, call the routes of the interface. The hub refuses agents that identify themselves, and keeps an honest one from acting alone.
- It trusts what a server says about its own tools.
- A secret inside the arguments of a call is hidden only when it looks like one.
- The MCP servers of plugins ([plugins.md](plugins.md)) still go to each project's files.

Code: `server/modules/mcp-hub.js` and its folder, `web/js/mcp-hub/`, `ghostdev mcp` in `bin/ghostdev`. Tests: `server/test/mcp-hub.test.js`.
