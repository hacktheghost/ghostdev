# Crews

**Status: the server API, the agent command and the screens exist.** In the app ("Crews" in the sidebar), creating a crew from a template, editing it, assigning a mission and following it in the mission view were seen working in a browser with a stand-in agent. Approving a request, stopping and removing a mission were run at phone size ([qa/phone-crews-tabs.md](qa/phone-crews-tabs.md)). Helpers and the review gate have not been run from the interface; the [API](api.md#crews) covers them. Details: [qa/ui-smoke-v3.md](qa/ui-smoke-v3.md).

A **crew** is a team you define once: 1 to 12 members, exactly one of them the lead. Each member has a name, a role, an agent, optionally a model and permission mode, instructions, and whether it may spawn helpers. A crew can be limited to some projects.

A **mission** is a piece of work you assign to a crew in a project (`POST /crews/assign`). ghostdev starts the lead in its own workspace with a briefing. The lead splits the work and delegates; each member gets its own workspace and branch, whose start is the delegator's last commit (or the mission's base). Reports come back to whoever delegated, as messages, with the branch and what changed. The lead merges, and the lead's report finishes the mission.

A [company](companies.md) assigns missions to crews on its own, toward objectives you set. A crew that works for one cannot be deleted before it is taken out.

## Delegation

Inside a mission, agents use [`ghostdev`](agent-cli.md#in-a-crew-mission): `crew`, `crew say`, `delegate`, `spawn`, `report`. A refusal says what to do instead.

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

With `autoAllowCrewCommands` on, an agent can run the project's checks, hand work to a member with a wider permission mode than its own lead, and write to other agents, all without asking. These limits and approvals are workflow guards, not security boundaries. Read [SECURITY.md](SECURITY.md#agents-running-without-asking).

## Role catalogue and templates

`server/data/roles.json` holds 96 roles in ten domains: core, software, manufacturing, mergers and acquisitions, legal, finance, business, cybersecurity, networking and marketing. A member whose role is a catalogue id takes its name, instructions, spawn permission and portrait from it when you leave them out; a role can also be free text. Changing the file takes effect without a restart, and existing members keep the instructions they were saved with.

Templates to start from: `feature-squad`, `bugfix-pair`, `research-docs`, `quality-8d`, `ma-diligence`, `contract-review`, `security-assessment`, `network-change`, `social-media`. Their members use Claude Code.

The roles are prompts. A legal, financial or security role does not make an agent's output expert advice; review it as you would any agent output.

Portraits are credited in [web/assets/crew/CREDITS.md](../web/assets/crew/CREDITS.md).
