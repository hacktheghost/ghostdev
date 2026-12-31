# What has been tried, and what has not

ghostdev says of every feature what it was seen doing and what nobody has run yet. A row changes when somebody has done it; if you have, on a system or with an agent named here as missing, [tell us](../CONTRIBUTING.md#reporting-what-you-tried).

Every feature also has automatic tests, on Linux and, for the server, on Windows. This page is about use by hand or in a real browser.

"UI + API" means the feature has screens in the app. For the last five rows, the screens were walked once in a browser with a stand-in agent, not with real Claude Code; [docs/qa/ui-smoke-v3.md](qa/ui-smoke-v3.md) says what was run on each and what was not.

| Feature | Status | Documentation |
|---|---|---|
| Projects, workspaces, sessions | UI + API | [workspaces.md](workspaces.md) |
| Tiles and floating windows | UI | [workspaces.md](workspaces.md#layouts) |
| Changes panel and diff viewer | UI + API | [workspaces.md](workspaces.md#changes-and-diffs) |
| Fan-out, compare, pick | UI + API | [workspaces.md](workspaces.md#fan-out-compare-pick) |
| Continue with another agent, reviews between agents, models | UI + API | [handoff.md](handoff.md) |
| Task board, agent messages | UI + API, agent CLI | [workspaces.md](workspaces.md#task-board) |
| Files for agents: drop, paste or pick them anywhere; agents can ask for them | UI + API, agent CLI. Seen working with a stand-in agent and desktop Chromium. Not run: real phones, the Windows app | [files-drop.md](files-drop.md) |
| Artifacts: pages and documents agents publish, with versions, comments and share links (off by default) | UI + API, agent CLI. Seen working with a stand-in agent and desktop Chromium. Not run: real agents, phones, nginx with the new rules | [artifacts.md](artifacts.md) |
| Automations | UI + API | [workspaces.md](workspaces.md#automations), [automation-triggers.md](automation-triggers.md) |
| Preview of dev servers, with an element picker that sends a selector and HTML excerpt to the agent | UI + API, off by default | [workspaces.md](workspaces.md#preview) |
| Agent browser: a real browser per workspace that agents drive with `ghostdev browser`, shown live in the workspace, with take-over by mouse, touch and keyboard | UI + API, agent CLI. Needs Chromium, Chrome or Edge on the server. Seen working on Linux with Chromium. Not run: a real agent, a real phone, Windows, macOS | [agent-browser.md](agent-browser.md) |
| Database panel: tables, rows, structure, statements and CSV of SQLite, PostgreSQL, MySQL and MariaDB, read only until you allow writes; `ghostdev db` for agents | UI + API, agent CLI. SQLite needs Node 22.16 or `sqlite3` on the server, MySQL its client. Seen working with real SQLite and PostgreSQL 17. Not run: a real MySQL or MariaDB, a real agent, Windows | [database-panel.md](database-panel.md) |
| File panel, peek, inbox, PWA, backgrounds | UI | [file-explorer.md](file-explorer.md), [workspaces.md](workspaces.md) |
| Chat view of a session (Claude Code) | UI + API. Seen working with a synthetic transcript: steps, edits, requests, message box, usage, live updates, paging. Not run: a real Claude Code session, so answering its dialogs | [chat.md](chat.md) |
| Voice dictation of prompts | UI only, in browsers with the Web Speech API. The browser recognizes the speech and may send the audio to its vendor; ghostdev's server receives none. Seen working with a stand-in recognizer. Not run: real recognition in any browser | [dictation.md](dictation.md) |
| Ghost, the assistant: one agent that sees every workspace, as an animated floating mascot with a panel, quick questions and voice | UI + API, agent CLI. A session of an installed agent with a capability of its own; no model is called by ghostdev and there is no API key. Ending a session or archiving a workspace needs the user's yes. Seen working with a stand-in agent and a stand-in recognizer: the conversation in the panel, every pose, the badge, voice with undo, reduced motion. Not run: a real agent, a real microphone, a real phone | [assistant.md](assistant.md) |
| Remote access from a phone through your own relay, paired by QR code, encrypted end to end | UI + API, off by default. Seen working with desktop Chromium as the phone and a relay on the same machine. Not run: real phones, a relay on a public server | [remote-access.md](remote-access.md) |
| Several machines: other ghostdev servers, or machines you reach by SSH, in the same sidebar, with their terminals | UI + API, off until one is added. Seen working with two servers on one computer and desktop Chromium: pairing, terminals, chat, a cut and the return, removal. By SSH, only with a stand-in for `ssh`. Not run: two real computers, real SSH, a login proxy, Docker | [machines.md](machines.md) |
| Sharing with other people as Editor or Viewer of chosen projects; an Editor has the server user's shell | UI + API, `ghostdev auth`, with the built-in sign-in or that of an identity proxy in front ([reverse-proxy.md](reverse-proxy.md#sign-in-by-the-proxy)). Seen working on Linux with desktop Chromium and a real nginx: invitations, a new password, roles, a stand-in identity proxy, forged headers refused, a Viewer's real terminal staying read-only. Not run: a real identity provider, nginx-proxy-manager, Docker, real phones. No shared terminals with the Windows session host | [sharing.md](sharing.md) |
| Crews | UI + API, agent CLI. Seen working: crew from a template, editing, assigning a mission, the mission view. Not run: approvals, helpers, stopping, review | [crews.md](crews.md) |
| Companies of agents: crews with standing objectives and a chief that plans on a rhythm, within a budget | UI + API, CLI. Seen working with stand-in agents in desktop Chromium, also at phone size: set up from a template, plan, approval, missions, report, a usage brake, pause, stop everything. Not run: real agents, real usage readings, Telegram, a real phone | [companies.md](companies.md) |
| Installing and updating agents, PowerShell 7 and Git | UI + API, `ghostdev agents`. Tested on Linux with stand-ins for npm and the vendors; no real package installed, nor tried on Windows or macOS | [software.md](docs/software.md) |
| Resource guard | UI + API, agent CLI. Tested with made-up readings and stand-in agents; never under real memory pressure, nor on Windows or Docker | [machine-guard.md](machine-guard.md) |
| Checks (definition of done) | UI + API, agent CLI. Seen working: define, run, output, history. Not run: automatic triggers, the task gate | [checks-and-history.md](checks-and-history.md#checks) |
| Checkpoints and rewind | UI + API. Seen working: save, compare, restore all, undo. Not run: restoring some files, the secrets option | [checks-and-history.md](checks-and-history.md#checkpoints) |
| Activity timeline | UI + API. Seen working: a workspace's activity and the project overview | [checks-and-history.md](checks-and-history.md#timeline) |
| Harness manager (Claude Code configuration) | UI + API. Seen working: project memory, permission rules, history. Not run: skills, subagents, commands, hooks, MCP servers, trash | [harness.md](harness.md) |
| Plugins: themes, panels in a closed frame, skills and MCP servers, from a folder, a git address or a small catalog | UI + API, CLI. Seen working with desktop Chromium: theme, note panel, a hostile test panel kept in its frame, a skill and an MCP entry written to a project, update and removal. Not run: a real Claude Code session using an installed skill or MCP server, a remote git host, Windows, Safari, Firefox | [plugins.md](plugins.md) |

Not tested: real phones and tablets (only narrow browser windows), Safari, Firefox, and building the Docker image. The desktop application for Windows and Linux is an unsigned preview: [desktop/README.md](../desktop/README.md) says what works.
