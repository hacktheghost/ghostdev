# The `ghostdev` command

What an agent in a workspace uses to see its tasks, peers and messages, work in a crew and run checks. It talks to the local server with `GHOSTDEV_URL`, `GHOSTDEV_WS` and `GHOSTDEV_TOKEN`, which ghostdev sets in workspace sessions, so it works only there. Claude Code also gets a [skill](../agent-skill/ghostdev/SKILL.md) that explains when to use it. In a shell where `ghostdev` is not found, use `"$GHOSTDEV_CLI"`.

Never print or pass on `GHOSTDEV_TOKEN`.

## What there is

`ghostdev capabilities` prints the index every session starts with, `ghostdev help <topic>` the commands and the guide of one topic. Both, `--help`, the skill, the MCP tools and this table come from one file, `server/data/capabilities.json`; a test fails when a command is missing from it.

<!-- capabilities: made by scripts/capabilities.mjs -->
| Topic | What for | Who | Needs the user | MCP tools |
|---|---|---|---|---|
| `crews` | Design a team of agents for the project, or import the agent files it has. You read, change and accept it. | Every session | Yes: the user answers in the app | `crew_propose`, `crew_templates`, `crew_proposals` |
| `companies` | Several crews with standing objectives and a chief. Created paused, only if you accept it. | Every session | Yes: the user answers in the app | `company_propose` |
| `messages` | A question or a decision reaches your inbox; agents of the same project write to each other. | Every session | As the session's permission mode says | `status`, `list_agents`, `ask_user`, `send_message`, `read_messages` |
| `notify` | A message or a file on your phone, when the Telegram bot is set up. | Every session | As the session's permission mode says | `notify_user` |
| `files` | A card with a place to drop what only you have, and downloads of what the agent made. | Every session | Yes: the user answers in the app | `request_file`, `wait_for_file`, `list_files`, `offer_files` |
| `pages` | A report, a mock-up or a chart, in the app, to comment on. | Every session | As the session's permission mode says | `publish_page`, `page_comments` |
| `browser` | A browser of the workspace, which you see live and can take over. | Every session | As the session's permission mode says | `browser_open`, `browser_snapshot`, `browser_act`, `browser_wait`, `browser_screenshot`, `browser_log`, `browser_close` |
| `databases` | Those you connected and let agents use; read only unless you allow writes. | Every session | As the session's permission mode says | `db_list`, `db_schema`, `db_query` |
| `tasks` | Take, add and finish the tasks of the project; some need your approval to count as done. | Every session | As the session's permission mode says | `task_list`, `task_add`, `task_claim`, `task_done`, `task_block` |
| `checks` | The tests and checks you defined, with their last result. | Every session | As the session's permission mode says | `checks_list`, `check_result`, `check_run` |
| `machine` | Builds and full test suites run one at a time on this machine. | Every session | As the session's permission mode says | `machine_status` |
| `mission` | In a mission: hand out work, report, write to the crew. Your limits and approvals hold. | In a crew mission | As the session's permission mode says | `crew_status`, `crew_say`, `crew_release`, `delegate`, `spawn_helper`, `report` |
| `chief` | Only the chief of a company, during its cycle. | The chief of a company | Yes: the user answers in the app | `company_brief`, `company_assign`, `company_skip`, `company_drop`, `company_progress`, `company_submit` |
| `ghost` | Only Ghost, the assistant: sees every project and asks you before ending anything. | Ghost | Yes: the user answers in the app | - |
| `help` | This list, and the MCP servers you opened to the project. | Every session | No | `ghostdev_help` |
| `user` | Schedules, model providers, MCP servers, plugins, people and other machines. Agents only know where these are. | The user only | Not for agents | - |
<!-- /capabilities -->

### What each agent knows from the start

The index is about 500 tokens; everything else is read when it is needed. Characters, and tokens at four characters each, from `node scripts/capabilities.mjs --size`:

| | Characters | Tokens |
|---|---|---|
| The index (`ghostdev capabilities`) | 2,004 | 500 |
| The skill's description; the skill once opened | 787; 4,193 | 200; 1,050 |
| Names of the tools; tools with their schemas (in a mission) | 912; 14,964 (17,371) | 230; 3,740 (4,340) |

| Agent | How it knows | Tried with the real CLI |
|---|---|---|
| Claude Code, and model providers in it | MCP tools with the index as their instructions, the skill, and the hint. Claude Code loads only the names of tools and the index at the start ([its documentation](https://code.claude.com/docs/en/mcp)) | Not with this |
| Qwen Code, and model providers in it | MCP tools with the index, and the hint. Whether it shows a server's instructions to the model is not confirmed | Not with this |
| Codex | MCP tools with the index, by `-c mcp_servers.ghostdev...` for that session. Its documentation asks that the first 512 characters stand alone, and they do | No |
| Copilot CLI | MCP tools with the index, by `--additional-mcp-config` | No |
| Antigravity | MCP tools once you press *Connect Antigravity* in Settings; the hint before that | Not with this |
| Pi | The index as an appended system prompt. It has no MCP | No |
| Gemini CLI, opencode, Kiro, your own agents | Only `GHOSTDEV_AGENT_HINT`, a variable: an agent that does not look at its environment has to be told once to run `ghostdev capabilities` | No |

A CLI too old for the option starts without the tools: below Codex 0.140.0, Copilot CLI 1.0.121, Qwen Code 0.25.1 or Pi 0.76.0, or when its version cannot be read. The limits are the oldest versions we found evidence for, not the exact ones that brought it.

The tools call the same routes with the same token as the commands: what needs your yes there needs it here, and a tool of a mission exists only in one. `GHOSTDEV_AGENT_TOOLS=off` leaves them out. The list for people is in **Settings > What agents can do**.

## Crews and companies

| Command | Effect |
|---|---|
| `ghostdev crew propose [NAME] [--file FILE\|-] [--from PATH]... [--template T] [--member "NAME: ROLE"]... [--purpose T] [--why T] [--mission T]` | Propose a crew to the user; nothing is created |
| `ghostdev crew templates` | Templates and roles to start from |
| `ghostdev crew proposals` | Your proposals, with the user's answer |
| `ghostdev company propose --file FILE\|-` | The same for a company |

Format and rules: [crews.md](crews.md#a-crew-proposed-by-an-agent).

## Workspace, tasks and messages

| Command | Effect |
|---|---|
| `ghostdev status` | Your workspace, your tasks, tasks ready to claim, unread messages |
| `ghostdev peers` | Other workspaces of the project: state, branch, tasks |
| `ghostdev task list [--mine] [--status S]` | Tasks; `S` is `todo`, `doing`, `blocked`, `review` or `done` |
| `ghostdev task show <id>` | One task with description and result |
| `ghostdev task add <title> [--body TEXT] [--depends ID,ID] [--gate]` | New task; `--gate` requires the user's approval |
| `ghostdev task claim <id>` | Take a task |
| `ghostdev task done <id> [RESULT]` | Report the result (`-` reads stdin) |
| `ghostdev task block <id> <REASON>` | Say why you cannot continue |
| `ghostdev task release <id>` | Give a task back |
| `ghostdev msg send <id\|name\|human\|all> [TEXT]` | Send a message (omitted or `-` reads stdin) |
| `ghostdev inbox [--unread] [--peek]` | Messages to you; `--peek` leaves them unread |
| `ghostdev notify [TEXT] [--file PATH]... [--timeout S]` | Send a message and/or file(s) to the user's private Telegram chat(s) (`-` reads stdin; `--file` may be repeated) |

## Files from and for the user

Guide, options and exit statuses: [files-drop.md](files-drop.md#for-agents).

| Command | Effect |
|---|---|
| `ghostdev files request <WHAT AND WHY> [--accept LIST] [--max N] [--optional] [--wait=S\|--no-wait]` | Ask the user for files and wait (100 s); prints their paths |
| `ghostdev files wait <id> [--wait=S]` | Go on waiting, or read the answer |
| `ghostdev files list` | Your requests, and what the user has put in this workspace |
| `ghostdev files cancel <id>` | Withdraw a request |
| `ghostdev files offer <PATH>... [--title TEXT]` | Hand files of this workspace to the user, to download |

## Pages for the user

Guide and limits: [artifacts.md](artifacts.md#for-agents).

| Command | Effect |
|---|---|
| `ghostdev artifact publish <PATH> [--title TEXT] [--id ID]` | Show the user an HTML, Markdown, text or picture file, or a folder with `index.html`. The same path again makes a new version |
| `ghostdev artifact list` | What this workspace has published, with unread comments |
| `ghostdev artifact show <id>` | One, with its versions |
| `ghostdev artifact comments <id>` | What the user said about it; marks it read |
| `ghostdev artifact remove <id>` | Delete it with every version, comment and link |

## Ghost, the assistant

Only in the session of [Ghost](assistant.md); every other session is refused (403, exit status 3).

| Command | Effect |
|---|---|
| `ghostdev assistant overview` | Every project, workspace and session with its state, what waits for the user, the newest notices |
| `ghostdev assistant inbox [--unread]` | What agents wrote to the user, in every project |
| `ghostdev assistant peek <workspace\|session> [--lines N]` | The last lines an agent's terminal shows |
| `ghostdev assistant open <project> [PROMPT] [--name N] [--agent A] [--model M]` | A new workspace in a project, with an agent started on the prompt (`-` reads stdin) |
| `ghostdev assistant start <workspace> [PROMPT] [--agent A] [--model M]` | One more agent session in a workspace |
| `ghostdev assistant kill <session\|workspace> [--reason TEXT] [--timeout S]` | Ask the user to end a session, and wait for the answer (240 s by default; `--timeout 0` does not wait). Exit status 0 only when the user allowed it and it was done, 5 otherwise |
| `ghostdev assistant archive <workspace> [--reason TEXT] [--timeout S]` | The same for archiving a workspace |

From Ghost's session, `ghostdev msg send <workspace> [TEXT]` reaches a workspace of any project.

## In a crew mission

| Command | Effect |
|---|---|
| `ghostdev crew` | The mission, the limits and the members: at work, idle since when, or released |
| `ghostdev crew say <TEXT>` | One message to everyone on the mission |
| `ghostdev crew release <NAME>\|--finished\|--all [--force]` | For the lead: close the session of who is no longer needed ([crews.md](crews.md#closing-agents-that-are-no-longer-in-use)). `--force` also releases who is at work and cancels its open tasks. At most 20 in ten minutes |
| `ghostdev delegate <member\|role> <BRIEF> [--title T] [--depends ID,ID] [--from-base]` | Give a subtask to a member. Its branch starts from your last commit, or from the mission's base with `--from-base` |
| `ghostdev spawn <BRIEF> [--title T] [--depends ID,ID] [--from-base] [--agent A] [--model M]` | Start a helper, when allowed |
| `ghostdev report <TEXT> [--task ID] [--uncommitted] [--force]` | Finish your task and tell whoever gave it to you. The lead's report finishes the mission. `--force` cancels what you delegated that is still open |

Reports arrive as messages when you are idle: do not wait or poll.

## As the chief of a company

Only in the session of the chief, while its cycle is open ([companies](companies.md)).

| Command | Effect |
|---|---|
| `ghostdev company` | Objectives, departments, what happened since the last cycle, the budget, and the plan so far |
| `ghostdev company assign <department> <BRIEF> --objective ID [--title T] [--project P] [--despite WHY]` | Put a mission on the plan. `--despite` says why a department with open work must have more |
| `ghostdev company skip <department> <WHY>` | Nothing for this department now |
| `ghostdev company drop <item>` | Take something off the plan |
| `ghostdev company progress <objective> <EVIDENCE> [--percent N] [--achieved]` | What moved an objective. The user confirms that one is achieved |
| `ghostdev company submit <REPORT>` | Hand in the plan and end the cycle |

## Checks

| Command | Effect |
|---|---|
| `ghostdev checks [NAME]` | The project's checks and last results, or one's output |
| `ghostdev check [NAME] [--timeout S]` | Run one (or all) and wait; default wait 540 seconds |

## The machine

See [machine-guard.md](machine-guard.md).

| Command | |
|---|---|
| `ghostdev run-heavy [--max-wait S] -- CMD...` | Waits for its turn among the heavy commands of all agents, runs CMD at low priority and ends with its exit status; 9 if the turn did not come within S seconds. For builds, full test suites, headless browsers |
| `ghostdev machine status` | The level and why, what is left, heavy commands and what is frozen |
| `ghostdev machine incidents [ID]` | Not for agents: past incidents |
| `ghostdev machine freeze SESSION`, `thaw SESSION` | Not for agents: stop a session where it is, and let it go on |

## The browser

A browser of the workspace's own on the server, which the user sees live and can take over. See [agent-browser.md](agent-browser.md).

| Command | Effect |
|---|---|
| `ghostdev browser status` | Whether there is a browser, where it may go, who is driving |
| `ghostdev browser open <url> [--new] [--size S]` | Open a page (`localhost:3000`, `:3000`, `https://…`). `--new` in a new tab. `S` is `phone`, `tablet`, `desktop` or `800x600` |
| `ghostdev browser snapshot [REF] [--interactive] [--all] [--max N]` | The page as text; what can be used carries a reference such as `e12` |
| `ghostdev browser click <ref> [--double] [--right] [--accept]` | `--accept` says yes to a dialog the page shows because of it |
| `ghostdev browser type <ref> <TEXT> [--append] [--submit]` | Replace what a field holds (`-` reads stdin); `--submit` presses Enter after it |
| `ghostdev browser press <key> [--ref REF]` | `Enter`, `Escape`, `Tab`, `ArrowDown`, `Control+A` |
| `ghostdev browser select <ref> <OPTION>...` | Choose in a list, by text or value |
| `ghostdev browser hover <ref>` | Move the pointer there |
| `ghostdev browser scroll [up\|down\|left\|right\|top\|bottom\|REF] [PIXELS] [--ref REF]` | Scroll the page, or the element of `--ref` |
| `ghostdev browser wait <text T\|gone T\|url PART\|idle\|REF\|MS\|user> [--timeout S]` | Wait until it is so (15 s by default, 120 at most); `user` until the user hands the browser back |
| `ghostdev browser screenshot [--full] [--ref REF]` | A picture in `.ghostdev/browser/shots`; prints its path |
| `ghostdev browser console [--all]` | Errors and warnings since the last time |
| `ghostdev browser network [--all]` | Failed and blocked requests since the last time |
| `ghostdev browser back`, `forward`, `reload`, `resize <S>` | |
| `ghostdev browser tabs`, `tab <id>`, `close [ID] [--all]` | |
| `ghostdev browser eval <JS>` | Only when the user has allowed it in the settings |

A blocked address, a stale reference, a wait that ran out and a browser the user is driving all end with exit status 5 and say what to do.

## Databases

The databases the user connected and lets agents use. See [database-panel.md](database-panel.md).

| Command | Effect |
|---|---|
| `ghostdev db list` | Their names, and where writes are allowed |
| `ghostdev db schema <NAME> [TABLE]` | The tables, or the columns and indexes of one |
| `ghostdev db query <NAME> <SQL> [--max N] [--write]` | Run one statement (`-` reads stdin). Read only without `--write`, which works only where the user allowed writes. 100 rows by default |

A refused write, a failed connection and an exceeded limit end with exit status 5.

## Not for agents: the sign-in password

`ghostdev auth set-password`, `ghostdev auth logout-all` and `ghostdev auth status` are for whoever runs the server. They work on the state directory with the server's own code and need neither a workspace nor a running server; see [configuration.md](configuration.md#built-in-sign-in). They are not among the commands agents may run without asking.

## Not for agents: plugins

`ghostdev plugins` lists, installs, enables, disables, updates and removes [plugins](plugins.md). It is for the user, in a terminal outside ghostdev: inside a workspace only the list works. It talks to the server on this machine (`http://127.0.0.1:9090`, `GHOSTDEV_STATS_PORT` or `--url`).

- `enable` and `update` print what the plugin asks for and wait for a `y`. Without a terminal to answer on they stop and print the digest to pass with `--confirm`.
- `--project NAME` says where skills and MCP servers go; `--user` puts skills in `~/.claude`. Secrets cannot be typed here: they are read from the agent's environment, or typed in Settings.
- With the [sign-in](configuration.md#built-in-sign-in) on, it works for whoever can read the state directory (`--state-dir`). It does not work with the Windows application, whose server asks for a key of its own.

## Not for agents: model providers

`ghostdev providers` lists, adds, tests and removes [model providers](providers.md), and prints their spending and balance. It is for the user, in a terminal outside ghostdev; inside a workspace it is refused. It reaches the server as `ghostdev plugins` does.

- `add <preset>` reads the key from standard input or from the first line of `--file PATH`, never from an argument. `--cap-day` and `--cap-month` take USD or `none`; `other` also needs `--name`, `--model` and `--anthropic-url` or `--openai-url`.
- `test <id>` sends one small request, which the provider charges.
- `spend [id]` prints what ghostdev counted; `balance [id]` what the provider last said, and `--refresh` asks again.

## Not for agents: installing agents

`ghostdev agent start <id>` starts an agent in the terminal of ghostdev it is typed in, a model provider with its address and key included ([workspaces.md](workspaces.md#an-agent-without-a-workspace)). For the user: it is refused where an agent is at work.

`ghostdev agents` lists the agent CLIs (and PowerShell 7 and Git on Windows) with their version, the newest one and who installed them. For the user, in a terminal outside ghostdev, it also installs and updates them, the same way as the interface ([software.md](software.md)). Inside a workspace only the list and `versions` work; the rest ends with status 3.

- `install <id> [--method managed|script]` and `update [id...]` print each step on standard error and the result on standard output. Ctrl-C cancels, and nothing is left behind. `--no-wait` returns at once. `update` without a name puts in every new version of what ghostdev installed.
- `versions [id]` shows the version in use, the one to go back to and the history; `rollback <id>` goes back and skips the version it leaves; `remove <id>` deletes what ghostdev installed.
- `keep <id>|all on|off`, `skip <id> [VERSION|none]`, `pause` and `resume` are the settings of the updates.
- A failed installation ends with status 5 and says why; a cancelled one with 8.
- It reaches the server as `ghostdev plugins` does.

## Not for agents: companies

`ghostdev company list|show|report|cycle|approve|veto|tell|pause|resume|kill` runs [companies](companies.md) from a terminal outside ghostdev. A company is named by its name or id. It reaches the server as `ghostdev plugins` does; inside a workspace these are refused.

## Options and exit status

`--json` gives machine-readable output, `--help` (or `-h`) the help text.

| Exit | Meaning |
|---|---|
| 0 | Success |
| 1 | Server error |
| 2 | Usage |
| 3 | Not authorised, or not in a workspace |
| 4 | Not found |
| 5 | Refused by the current state (claimed, waiting, a limit), or a check did not pass |
| 6 | Sending too fast |
| 7 | Server unreachable |
| 8 | The user declined to give files; an installation was cancelled |
| 9 | No answer yet to a request for files (it stays open), or it expired; `run-heavy --max-wait` ran out |

## Permission prompts in Claude Code

The read commands run without asking in every session ghostdev starts; the coordinating ones also in crew sessions, unless the crew turns that off. Everything else follows the session's permission mode. The exact lists are in [SECURITY.md](SECURITY.md#agents-running-without-asking).
