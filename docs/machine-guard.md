# The resource guard

Several coding agents on one machine compile, run test suites and open browsers at the same time. When memory runs out the whole machine stops answering, terminals included. The guard measures what is left, keeps new work from starting when it does not fit, and freezes agents before the machine falls over. It is on by default.

It is not a sandbox. It lowers the chance of a crash caused by what agents run in ghostdev; it cannot rule one out (see [What it does not do](#what-it-does-not-do)).

## Levels

| Level | Begins when, on a machine with 20 cores and 16 GB | What ghostdev does |
|---|---|---|
| Normal | | Starts what fits. A new agent needs its usual memory free above the *under pressure* threshold |
| Getting tight (`warning`) | under 3.2 GB available, or load 22 | Measures more often, shows it in the top bar |
| Under pressure (`contain`) | under 1.9 GB, or load 32 | Starts no new agents, browsers, previews or heavy commands; delegations wait in their queue; automations skip their run; crew leads are told to finish what is open; agents get a lower priority |
| Emergency (`emergency`) | under 1 GB, or load 48 | Pauses missions and freezes agents, one every 3 seconds, the least important first |

Memory is what the kernel says is available (`MemAvailable`), not what is free. Swap that fills up or is being read back, the time programs spend waiting (`/proc/pressure`), the disks of the state directory and of the worktrees and the number of processes count too. Low disk space never causes an emergency: freezing agents would not free any.

A level rises after 3 to 8 seconds of bad readings and falls after 30 to 45 seconds of good ones, one step at a time, so that it does not flicker. Thresholds come from the memory and cores of the machine; change them in Settings, Machine, or with [variables](configuration.md#resource-guard).

## What may start

- Asked before starting: agent sessions, workspaces with an agent, fan-outs, missions, delegations, automation runs, agent browsers, previews and heavy commands. Installations of programs ([software.md](software.md)) count with 512 MB and wait instead of being refused, and an update nobody asked for only begins at the normal level with no heavy command running. While an agent CLI is being updated, work that would start it by itself (missions, delegations, companies, automations) waits (`machine.agentUpdating`). A plain shell is never refused: it may be what you need to look at the problem.
- An agent is counted at what running agents of the same CLI use, and at 600 MB while none runs. What was just started stays counted for a minute, before it shows in the readings.
- What has a queue waits there and starts by itself. The rest is refused with the reason, and the interface offers **Start anyway**. There is no "anyway" in an emergency, and only the Owner has it.

## Freezing

A frozen process is stopped (`SIGSTOP`, or the kernel's cgroup freezer) and continues where it was. It keeps its memory, which the kernel can move to swap; what freezing stops is the growth.

- **Order:** crew members and single agents by weight, then crew leads, then sessions on a screen. They continue in the reverse order, one every 10 seconds, as soon as the readings are out of the emergency; if that brings it back, the next ones wait longer.
- **Never:** the server, ttyd, tmux, nginx, the session host, plain shells, Ghost the assistant, and a session you typed in during the last two minutes.
- The first process of a terminal is never stopped, because tmux would take it for a job that ended. The wrapper that starts agents (`server/lib/run-agent.sh`) stays awake and holds the agent's processes. It wakes them itself if the server has not renewed the order for 10 minutes, so a server that died does not leave agents frozen.
- An agent started before this version was installed stays awake itself; only the commands it runs are stopped.
- A model's connection may time out while its agent is frozen. The agent CLIs retry; some may show an error and wait for the next message.

A frozen agent that is released or closed ([crews.md](crews.md#closing-agents-that-are-no-longer-in-use)) is not woken up to say goodbye: its terminal is closed first, and its processes, continued after that, end at once and give their memory back. An agent that is being released is never frozen. Waking a released agent is asked for like any start.

**Killing** is the last step, only after 60 seconds of emergency with nobody left to freeze, one every 10 seconds: spare agent processes that ghostdev keeps ready, then idle agents whose conversation can be resumed (they go to sleep), then sessions marked **May be closed** in the panel. Nothing else is closed. Each is in the incident, and a closed session gives a notice.

## Heavy commands

`ghostdev run-heavy -- npm test` waits for its turn on the machine, says its place, runs at low priority and ends with the command's exit status. One runs at a time by default. Agents are told about it by the skill and in crew briefings. Compilers, test runners, container builds and browsers that were started without it are recognised by name, counted, and shown as *outside the queue*; they are not stopped for that.

Agents are not allowed to use it without asking by default: it runs any command. A permission rule such as `Bash(npm test)` does not match `ghostdev run-heavy -- npm test`; add a rule for the wrapped command if you want one.

## Incidents

Each time the level leaves normal is one incident: the readings, the heaviest sessions at the worst moment, and what was done. The last ones are in the Machine panel, in `ghostdev machine incidents`, and in the state directory (`machine/incidents.json`). There is a notice when the machine comes under pressure, on an emergency and on recovery, and with the [Telegram bridge](telegram-bridge.md) one message per incident.

If ghostdev did not stop cleanly, it says so at the next start with the last readings, and whether the whole machine went down or only the server.

## Protection by the system

| | Linux service | In Docker | Linux desktop | Windows, macOS |
|---|---|---|---|---|
| Levels, admission, queue, incidents | yes | yes | yes | yes |
| Lower priority for agents | yes | yes | yes | no |
| Freezing | yes | yes | yes | no |
| Agents are the kernel's first choice when memory runs out (`oom_score_adj` 500, heavy commands 700) | yes | yes | yes | no |
| Server, terminals and tmux are among its last (`OOMScoreAdjust=-900`, nginx `-500`) | yes, where systemd is allowed to | no: raise it for the container, see `docker-compose.yml` | no | no |
| A memory limit and processor share per agent | with a systemd user manager | no: limit the container | with a systemd user manager | no |

Settings, Machine lists what is active on yours.

**A limit per agent** needs the systemd manager of the user who owns the terminals. `sudo ./install/install.sh --agent-limits` keeps it running (`loginctl enable-linger USER`). Every agent started after that runs in a scope of its own; on 16 GB with `MemoryHigh` 8 GB, `MemoryMax` 10.4 GB and `CPUWeight` 50. Without it everything else still works. Turning lingering off again ends those scopes, and the agents in them.

Lowering a process's priority cannot be undone without root. Where the kernel groups processes by session (autogroup) the group's priority is changed, which can be undone; otherwise agents that were running under pressure keep `nice` 5.

In a container (LXC) the load and pressure readings may be those of the host, and the memory of other guests cannot be seen.

## What it does not do

- It does not see what was started outside ghostdev, except to count compilers, tests and browsers.
- A single program that takes all the memory within a few seconds can be faster than the readings. Then only the kernel's own choice protects the server, and a limit per agent where there is one.
- It does not free the memory of what it freezes. With no swap there is nothing to move it to.
- With `GHOSTDEV_GUARD=watch` it measures, warns and records, and touches nothing.

## For checks and development

`GHOSTDEV_GUARD_FAKE=/path/load.json` replaces the readings by those of a file, with sizes in MB (`cpu`, `load1`, `cores`, `psi`, `swapInRate`, `pids`, `memTotal`, `memAvailable`, `swapTotal`, `swapUsed`, `disks`) and shortens the waits. `scripts/ui-stack.sh --fake-load` sets it up; `scripts/ui-machine-check.mjs` goes through every level. Do not use it on a real server.

Code: `server/lib/guard/` (readings, levels, processes, admission, control, protection, incidents, heavy queue), `server/modules/machine.js`, `server/modules/orchestration/pressure.js`, `web/js/machine/`. A module that starts something asks `app.machine.require({ kind, agent })`, which throws the refusal, or `app.machine.admit(...)`, which answers `{ ok, code, message, params }`.
