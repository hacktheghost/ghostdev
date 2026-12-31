# Crews

**Status: the server API, the agent command and the screens exist.** In the app ("Crews" in the sidebar), creating a crew from a template, editing it, assigning a mission and following it in the mission view were seen working in a browser with a stand-in agent. Approving a request, stopping and removing a mission were run at phone size ([qa/phone-crews-tabs.md](qa/phone-crews-tabs.md)). Helpers and the review gate have not been run from the interface; the [API](api.md#crews) covers them. Details: [qa/ui-smoke-v3.md](qa/ui-smoke-v3.md).

A **crew** is a team you define once: 1 to 12 members, exactly one of them the lead. Each member has a name, a role, an agent, optionally a model and permission mode, instructions, and whether it may spawn helpers. A crew can be limited to some projects.

A **mission** is a piece of work you assign to a crew in a project (`POST /crews/assign`). ghostdev starts the lead in its own workspace with a briefing. The lead splits the work and delegates; each member gets its own workspace and branch, whose start is the delegator's last commit (or the mission's base). Reports come back to whoever delegated, as messages, with the branch and what changed. The lead merges, and the lead's report finishes the mission.

A [company](companies.md) assigns missions to crews on its own, toward objectives you set. A crew that works for one cannot be deleted before it is taken out.

## Delegation

Inside a mission, agents use [`ghostdev`](agent-cli.md#in-a-crew-mission): `crew`, `crew say`, `crew release`, `delegate`, `spawn`, `report`. A refusal says what to do instead.

Mission states: `planning`, `running`, `review` (waiting for your approval, with `gate: human`), `done`, `stopped`, `failed`. Stopping a mission blocks new delegations, holds its messages and asks members to summarise; it archives nothing. It can be resumed.

## Limits and approvals

| Setting | Default | Range |
|---|---|---|
| `limits.maxActive`: agents at work at once | 4 | 1 to 12 |
| `limits.maxDepth`: delegation depth | 1 | 1 to 2 |
| `limits.maxSpawnsPerMission`: agents started per mission | 8 | 0 to 40 |
| `approveSpawns`: each delegation waits for your approval | off | |
| `autoAllowCrewCommands`: coordination commands run without a permission prompt | on | |
| `paused`: no new delegations | off | |

`GHOSTDEV_CREW_MAX` (12) limits crew agents at work across all crews. A repeated brief and delegation loops are refused.

A member on a [model provider](providers.md#permission-modes) has no auto mode: its `auto` edits without asking and asks you before commands. The editor says so beside the mode.

With `autoAllowCrewCommands` on, an agent can run the project's checks, hand work to a member with a wider permission mode than its own lead, and write to other agents, all without asking. These limits and approvals are workflow guards, not security boundaries. Read [SECURITY.md](SECURITY.md#agents-running-without-asking).

## Closing agents that are no longer in use

An agent that has finished keeps a session, a process and memory. ghostdev **releases** it: its session ends and its place under the limits is free. Its workspace, branch, uncommitted files, report and transcript stay. It is **woken** when it is needed again.

| Setting (crew editor, `release`) | Default | Values |
|---|---|---|
| `after`: members and helpers | 10 minutes | 0 (at once) to 1440, or `null` (never) |
| `leadAfter`: the lead, once the mission is over | 30 minutes | the same |
| `archiveHelpers`: archive merged workspaces of helpers when a mission finishes | on | |
| `archiveMembers`: the same for named members | off | |

Crews saved before these settings existed use the defaults.

**During a mission** a member or helper is released `after` minutes from its last report, message or turn, once every task it was given is finished and reported. It is not released while:

- it is in a turn, has background work, or shows a permission prompt, a question or a [notice of its CLI](providers.md#notices-that-stop-the-cli);
- work it delegated is unfinished, or another open task on the board is assigned to it;
- a question it sent to you or to the lead has no answer (to you: any message with a question mark, or sent after its last report);
- a message is on its way to it, or something is typed at its prompt and not sent;
- a check or a review of its work is waiting or running.

The lead is told in one line, with the number of uncommitted files. You are not notified; it is in the activity.

**When a mission ends** members and helpers are released at once, and the lead `leadAfter` minutes later; talking to the lead starts its time again. One in the middle of a turn has up to two minutes to end it, and after a stop to send its summary. The lead of an open mission, or one in review, is never released. With `after` at never, nobody is released at the end either. The mission's summary says how many sessions were closed. What you start in those workspaces afterwards is yours and is left alone.

**By hand.** In the mission view: "Release" and "Wake" on each card, "Release finished" and "Release all" for the mission. The lead has `ghostdev crew release <name>`, `--finished` or `--all`. Neither closes an agent at work unless you confirm (`--force`), which cancels its open tasks.

**Waking.** Delegating to a released agent wakes it; so does "Wake", or a message from you to it. It starts in the same workspace, in the same conversation when its CLI can resume an exact one ([resume.md](resume.md)); otherwise, or if the CLI refuses that conversation in its first ten seconds, in a new one with a briefing that lists what it had done. Waking needs a free place (`maxActive`, and the company's own limit) but does not count as another agent started.

A wake is a start like any other: the [resource guard](machine-guard.md) may refuse it, and so may the cap of a [model provider](providers.md#caps). "Wake" then says why, with **Start anyway** where the guard allows it. A delegation waits in the queue when the machine is the reason. When it was a message from you, the message is kept, the agent's card says why it is not woken yet, and it is tried again every ten seconds.

**How a session ends.** An agent at an empty prompt is asked to leave with its CLI's own command (`/exit` in Claude Code and Antigravity; `/quit` in Codex, Gemini CLI, Qwen Code and Kiro) and has five seconds; then the session is closed. Other agents, any that is at work when you force it, and one the resource guard has frozen, are just closed. Your own shells in that workspace are not touched.

**Merged workspaces.** A released agent whose branch is contained in the lead's branch or in the base, with nothing uncommitted, is marked "merged: can be archived". When a mission finishes (`done` or `failed`), those are archived as the settings say, unless a terminal is open there. Archiving keeps the folder and the branch. Nothing is ever deleted.

**After a server restart** the time goes on from where it was. Members that had finished are not offered to be resumed.

**The first hour on a server that already had missions.** The first time a version that does all this starts, nothing is closed or archived by itself for 60 minutes. Within five minutes you get one notice that says who would be closed and when, and the same list stands above "Not in use" and "Crews" until the hour is over or you press "Understood". **Keep** on a crew sets both its times to never; "Undo", or the crew editor, brings them back. Closing by hand works during that hour. Restarting the server does not start it again. A new server has no such hour.

### In the sidebar

A mission and its agents are under **Missions**, not among your workspaces: the lead, the members it started and their helpers, each with its role. A released agent is dimmed and says "Released". When the mission ends it closes to one line, and a day later it moves to "Finished"; its archived workspaces are listed under it. **Keep in my workspaces** moves one to yours, and then the crew's settings do not archive it. More: [workspaces.md](workspaces.md#whose-things-are-where).

### Not in use

"Not in use" in the sidebar (shown with a count when there is something) lists the agents nobody needs: finished members, leads of missions that are over, and any other agent that has sat at its prompt for longer than the time you choose there (one hour by default). You close one or all; nothing on that list is closed without you, except what the rules above close. A session on screen, waiting for you, with a message or a check pending is not listed. Each one is looked at again before it is closed.

The Owner can do all of this. An Editor can release, wake and close in the workspaces shared with them, where they may already end sessions; releasing a whole mission is the Owner's.

## A crew proposed by an agent

Ask any agent in a workspace of the project, in your own words: "put together a team for this project". It runs `ghostdev crew propose` (or the tool `crew_propose`), and **nothing is created**. You get a notice (and so Telegram and push), and a card on top of **Crews**. There you:

- read why, each member's instructions, agent, model and permission mode, in the same form as any crew, and change what you like;
- see what was **asked for, not granted**: a permission mode above the one of the session that proposes, an agent it is not run by that spends on an API key or is a command of yours, limits above the defaults. The form holds the lower value; *Grant* is your choice, one by one;
- **Create crew**, or **Create and start** with the first mission it suggests (yours to edit), or **Decline** with a note. The agent gets the answer as a message, and `ghostdev crew proposals` shows it.

An agent in a plain folder proposes for the project that folder is in. If it is in none, the proposal arrives all the same, with a button that adds the folder as a project.

The same name proposed again replaces the one that waits. If that happens while you read, the form says so and an acceptance of the old text is refused. At most 3 wait per workspace (20 in all) and 6 are taken in an hour; one not answered in 14 days expires.

**Design a crew for this project** (the project's menu, *New crew*, the command palette) starts a session with that request ready. A company is proposed in the same way ([companies.md](companies.md#proposed-by-an-agent)).

The definition is flags, YAML or JSON, from a file or stdin:

```yaml
name: Metering
purpose: Keeps the collector and the dashboard right.
why: Two parts that change for different reasons.
members:
  - { name: Nora, role: lead, lead: true }   # a role of the catalogue, or any title
  - name: Milo
    role: Modbus engineer
    agent: claude
    model: opus
    permission: auto
    instructions: Owns collector/ and its register profiles.
mission: { title: Cover the collector with tests, body: Start with the profiles. }
```

`ghostdev crew templates` lists templates and roles; `--template`, `--from PATH` and `--member "Name: role"` start from something. Windows paths, a BOM, UTF-16 and CRLF, as PowerShell writes them, are read. The YAML is a subset: no anchors, tags or several documents.

## A crew from agent files

**Import from files** (*New crew*, or `ghostdev crew propose --from .claude/agents`) reads the sub-agents other tools keep. Name, role (from the description), instructions, model and the closest permission mode go into the form; a list of tools cannot be carried over, so it only suggests a mode, and never `yolo` from a session that does not have it. If no file is a lead, one of the catalogue is added.

| Tool | Folders, in the project and in the home folder | Format | Read in its documentation, 2026-12-31 |
|---|---|---|---|
| Claude Code | `.claude/agents` | Markdown | [sub-agents](https://code.claude.com/docs/en/sub-agents) |
| Codex | `.codex/agents` | TOML | [subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) |
| Qwen Code | `.qwen/agents` | Markdown | its sub-agents page |
| Antigravity | `.agents/agents`; `~/.gemini/config/agents` | Markdown | [subagents](https://antigravity.google/docs/subagents.md) |
| Gemini CLI | `.gemini/agents` | Markdown | [subagents](https://geminicli.com/docs/core/subagents) |
| Kiro | `.kiro/agents` | JSON or Markdown | [configuration reference](https://kiro.dev/docs/custom-agents/configuration-reference) |
| opencode | `.opencode/agents`; `~/.config/opencode/agents` | Markdown | its agents page |
| Copilot CLI | `.github/agents`; `~/.copilot/agents` | Markdown | **Not confirmed**: the folders are an assumption |

Pi has no sub-agents. All were tried with files written for the tests, none with files a real tool produced.

The crew remembers its files. When one changes, *Edit crew* says "changed since import", and you take what it says now (role, instructions and model; the permission mode stays yours) or keep your own. **Write as Claude Code agents** does the reverse: one file per member in `.claude/agents` of a project. Files that are there are only replaced after you say so, and `yolo` is not written.

## Role catalogue and templates

`server/data/roles.json` holds 96 roles in ten domains: core, software, manufacturing, mergers and acquisitions, legal, finance, business, cybersecurity, networking and marketing. A member whose role is a catalogue id takes its name, instructions, spawn permission and portrait from it when you leave them out; a role can also be free text. Changing the file takes effect without a restart, and existing members keep the instructions they were saved with.

Templates to start from: `feature-squad`, `bugfix-pair`, `research-docs`, `quality-8d`, `ma-diligence`, `contract-review`, `security-assessment`, `network-change`, `social-media`. Their members use Claude Code.

The roles are prompts. A legal, financial or security role does not make an agent's output expert advice; review it as you would any agent output.

Portraits are credited in [web/assets/crew/CREDITS.md](../web/assets/crew/CREDITS.md).
