# Companies of agents

A **company** keeps [crews](crews.md) working toward standing objectives without you assigning each mission by hand. It has departments, a chief, a rhythm and a budget. On each beat of the rhythm the chief reads what happened, plans what each department does next, and, unless you decide otherwise, waits for your approval.

A new company is **paused**. Nothing runs until you start it.

## Set one up

**Companies** in the sidebar, or "New company" in the command palette.

1. Choose a template (software product company, content studio, homelab operations) or build it from crews you have. A template creates the crews and the objectives in one go; everything can be changed before you save.
2. Choose the projects, and the agent and model that run the new crews.
3. Look at the brakes. Under **Usage right now** the form says whether the company could start with the ceilings you chose.
4. Create it, look over the objectives, and press **Start**. The first cycle comes with the rhythm; **Run a cycle now** does not wait.

| Part | What it is |
|---|---|
| Department | An existing crew with a remit in one sentence. 1 to 10 of them; a crew is one department of a company only once |
| Chief | The lead of one more crew. It is started once per cycle, in a workspace of its own, and only writes a plan |
| Objective | A standing goal with a result that can be checked, a priority and a department. The missions that served it are linked to it. Only you mark one achieved |
| Cycle | One turn of the chief, and the record of it |

In the sidebar everything a company makes is under **Companies**: the company, its cycle, the chief and the missions of that cycle, with earlier cycles behind one line. Nothing of it is among your workspaces. A plan that waits for you and an objective said to be reached are counted on the heading, also while it is closed.

### Proposed by an agent

`ghostdev company propose --file company.yaml` files a proposal: name, purpose, crews with their members, chief, departments and objectives. It appears on top of **Crews** and opens in the company form, under the rules of a proposed crew ([crews.md](crews.md#a-crew-proposed-by-an-agent)). It cannot ask for its brakes: rhythm, autonomy, budget and quiet hours are the defaults until you change them, and the company is created **paused**.

## The cycle

1. **Briefing.** The server gives the chief the objectives, what each department did since the last cycle, open and failed missions, what you told it, and the budget left.
2. **Plan.** The chief puts missions on the plan, says which departments it leaves without work and why, and hands it in (`ghostdev company`, [agent-cli.md](agent-cli.md#as-the-chief-of-a-company)). A department with an open mission gets another only if the chief says why.
3. **Approval.** With "Proposes, you approve" the plan waits in the inbox and on the company's page: approve, put in another order, or drop items with a reason that the chief reads next time.
4. **Start.** The server starts what was decided as ordinary missions, in order, while no brake holds. Worktrees, crew limits, approvals of spawns and review gates work as in any mission.
5. **Report.** What was finished since the last cycle, what is blocked, what was started, what needs you, and the spend: inbox, and Telegram when it is set up. The server writes it from its own records, so it costs no agent. A mission that ends later is in the next report.

Every cycle leaves an entry with what the chief saw, assigned and left, and what held it back. The last 40 are kept, and 8 weekly summaries.

A cycle survives a server restart: each step is written down before it is taken, so it is neither lost nor run twice. One that was due while the server was off is marked as skipped, not run late.

## Autonomy

| Level | What happens |
|---|---|
| Proposes, you approve (default) | Nothing on the plan starts before your answer |
| Acts within limits | The plan starts at once, never past the brakes |

An objective can have a level of its own. What crews already ask you for, such as approving spawns or a permission prompt, they still ask at either level. "I review each mission before it counts as done" adds the review gate to every mission of the company.

## Brakes

Past any of these nothing new starts. Work that is held back goes on by itself when there is room, and the page, the cycle entry and the CLI say what holds it. Missions already under way go on, but may not grow past the limit of agents.

| Brake | Default | Range |
|---|---|---|
| Missions per cycle | 2 | 1 to 10 |
| Missions in any 24 hours | 4 | 1 to 50 |
| Agents at work at once | 3 | 1 to 12 |
| Minutes for the chief to plan | 45 | 5 to 240 |
| Ceiling of a usage window (such as 5 hours), or of a provider's daily cap | 70 % | 1 to 100 |
| Ceiling of a weekly limit, or of a provider's monthly cap | 80 % | 1 to 100 |
| Quiet hours | 23:00 to 07:00 | any two times, or none |
| Rhythm | daily at 09:00 | at least 60 minutes apart, or only when you ask |

- **No reading, no work.** When the usage of a service is not known, is older than 15 minutes for a service that ghostdev polls, or its window has reset since, the company waits. For Claude both the 5-hour and the weekly window must have been read. You can let a company work without the meter of one service; the other brakes stay.
- **Claude reports its usage only while a session is open.** After a reset there is no reading until somebody opens one, so a company that runs at night would wait. "Let the chief start when a usage window has just reset" lets the chief's own session take the reading; departments still wait for it.
- **Providers paid by the token** ([providers.md](providers.md)) use the spending cap you set there. One without a cap holds the company.
- **The machine.** Each start asks the [resource guard](machine-guard.md); a company never forces a start.
- **Pause** starts nothing new. **Stop everything** also stops the company's missions and ends their agents. Branches and worktrees stay.

The ceilings limit when work starts. A mission that is under way can go past one: they are not a spending limit.

## What a chief can and cannot do

A chief is an agent that reads text written by other agents, so treat it as something that can be misled: a file or a report could try to talk it into other work.

It can:

- put missions on the plan of its own cycle, for the departments, objectives and projects of its company, within the limits. With "Acts within limits" they start without you.
- write progress and evidence on objectives, and claim that one is achieved.
- do what its agent and permission mode allow in its own workspace, like any agent. ghostdev tells it to change nothing; it does not enforce that.

It cannot, because the server refuses it:

- start, stop or approve anything itself, or act once its plan is handed in.
- change the company, its limits, ceilings, quiet hours, autonomy or departments, or resume it.
- mark an objective as achieved, or reach another company.
- answer the approvals of a crew.

What a mission does is up to its crew and the permission mode of its members. A company with "Acts within limits" and crews in `yolo` mode works on your projects without anybody looking: choose that knowingly. Like the limits of crews, these are guards for the workflow. An agent that can run commands as your user is not contained by them; see [SECURITY.md](SECURITY.md#agents-running-without-asking).

## Who sees what

Only the Owner creates, changes, starts, pauses or stops a company and answers its plans. An Editor or Viewer sees a company when **all** its projects are shared with them, to read only, and without usage meters, ceilings, costs or what you told the chief.

## From a terminal

```
ghostdev company list
ghostdev company show <company>
ghostdev company cycle <company>
ghostdev company approve <company> [ITEM...]
ghostdev company veto <company> <item> [WHY]
ghostdev company tell <company> <TEXT>
ghostdev company report <company>
ghostdev company pause|resume|kill <company>
```

API: [api.md](api.md#companies).

## When an agent is no longer used

The rules of the crews decide ([crews.md](crews.md#closing-agents-that-are-no-longer-in-use)). The members of a finished mission are released as in any other, and keep their workspace, with the branch you may want. The chief is there for one cycle only: two minutes after it ends its session is closed and its workspace archived, whatever its crew's times say. An agent that was released no longer counts for "Agents at once".

## Not tested

Everything here was run with stand-in agents, made-up usage readings and desktop Chromium. A company of real agents, real usage windows, a real provider, Telegram delivery and a real phone were not.
