# Data flows

What ghostdev itself sends out of the machine it runs on, read from the code on 2026-12-31. It is the source of [privacy.md](privacy.md): change both when one of these changes. "Switch" is what turns a flow off.

ghostdev has no analytics, no crash reports, no account and no server of its publisher that it reports to. Every flow below goes to a third party or to something you set up.

## By itself, without being asked

| What | When | To whom | What they get | Switch | Code |
|---|---|---|---|---|---|
| Public address lookup, on a server install (the desktop application turns it off) | While a page of ghostdev is open, at most every 5 minutes | `api.ipify.org` | The IP address | `GHOSTDEV_SHOW_PUBLIC_IP=false` | `publicIp()` in `server/lib/stats.js`; `show_public_ip` in `desktop/shell/supervisor/src/supervisor.rs` |
| Updates of the desktop application | 20 to 40 seconds after the start, then about every 6 hours; not on a metered connection. When there is a newer version, its package once | The update server of the publisher (`updates.url`; none yet, so nothing is asked), or `GHOSTDEV_UPDATE_URL` | The IP address, `ghostdev` as user agent, and which file is asked for: the channel and, with a package, the kind and the version. No identifier | Settings, About; `GHOSTDEV_UPDATE_URL=off` | `server/modules/desktop.js`, `server/modules/desktop/` |
| Newest versions of the installed agent CLIs, and on Windows of PowerShell 7 and Git | Once a day, and when the list of agents is looked at; each answer is kept 6 hours | `registry.npmjs.org`; `api.github.com` for PowerShell and Git; for Antigravity and Kiro the server their installer reads; `nodejs.org` when ghostdev has its own Node | The IP address, which of these programs are installed here, and `ghostdev` as user agent. Not their versions | `GHOSTDEV_AGENT_UPDATES=off` | `npmLatest()` in `server/lib/agent-versions.js`, `server/lib/software/sources.js`, `server/lib/software/updates.js` |
| Updates of the programs ghostdev installed ([software.md](../software.md)) | When a newer version is out | The same, and `github.com` or the vendor's download server | The IP address, and what npm sends | Settings, Agents: **Keep up to date**, **Pause updates**; `GHOSTDEV_AGENT_UPDATES=off` | `server/lib/software/ways.js`, `server/lib/software/download.js` |
| Usage limits of Codex | Every 5 minutes while the interface is in use | OpenAI, through the `codex` CLI | What that CLI sends to read its account and limits. No prompt | `GHOSTDEV_CODEX_USAGE=off` | `server/lib/usage-codex.js` |
| Usage limits of Antigravity | Every 5 minutes while the interface is in use | Google, through `agy usage` | The same | `GHOSTDEV_ANTIGRAVITY_USAGE=off` | `server/lib/usage-antigravity.js` |
| Usage limits of Qwen Code | From every 10 to every 60 minutes while the interface is in use, when it is signed in to a plan | Its provider, through the CLI's `/usage` screen | The same | `GHOSTDEV_QWEN_USAGE=log` or `off` | `server/lib/usage-qwen.js`, `server/lib/usage-qwen-screen.js` |
| Models of an agent | When a list of models is opened; kept 6 hours | The agent's provider, if its CLI asks it | What the CLI sends to list models. No prompt | `GHOSTDEV_AGENT_MODELS=off` | `server/lib/models.js`, `server/lib/model-listing.js` |
| Who is signed in | When the accounts are looked at; kept a minute | The agent's provider, if its CLI asks it | What the CLI's own status command sends | None of its own | `statusOf()` in `server/lib/accounts.js` |
| Balance of a [model provider](../providers.md) (DeepSeek, Kimi, OpenRouter) | Once you have saved its key: every 15 minutes while a page is open, every hour with none open if something was spent since | The address of that provider | The key, in a header. No prompt | Remove the provider or its key | `readBalance()` in `server/lib/providers/client.js`, `tick()` in `server/lib/providers/index.js` |

Claude's limits come from what Claude Code reports to its status line: nothing is asked for them (`server/lib/usage.js`).

## Because of something you do

| What | When | To whom | What they get | Switch | Code |
|---|---|---|---|---|---|
| The agents | You start or prompt one, or an automation, a crew or a [company](../companies.md) does. A company starts agents on its own rhythm once you have started it | The provider of that agent | Whatever the CLI sends: prompts, files it reads, output of commands. ghostdev does not see or limit it | Do not start it | `server/lib/launch.js`, `server/lib/agents.js` |
| Sessions of a model provider | You start one, or an automation, a crew or a company does | The address saved for that provider: a company (DeepSeek, Kimi, Z.ai, OpenRouter, or one you name), or a program on your machine or network (Ollama, LM Studio) | Prompts, files the agent reads, output of commands, and the key. The service may keep them or train on them, by its own terms | Remove the provider, or turn it off; a cap stops new sessions | `server/lib/providers/drivers.js`, `server/lib/providers/catalog.js` |
| Test of a model provider | You press **Test connection** | The same address | The key and a fixed sentence of six words | Do not press it | `server/lib/providers/client.js` |
| Servers of the [MCP hub](../mcp-hub.md) | You add or test one; then when a session of a project you opened it to lists or calls its tools | The address you gave, or whatever a program you named contacts | The headers you gave (keys), and the arguments an agent writes | Remove the server, or open it to no project; **ask me every time** for tools that change things | `server/modules/mcp-hub.js`, `server/modules/mcp-hub/client.js` |
| Written commit messages | You ask for one | Anthropic, through `claude -p`, or the command in `GHOSTDEV_AI_CMD` | The staged changes (up to 60 KB), the names of the files and the last ten commit subjects | Do not use the button; another command in `GHOSTDEV_AI_CMD` | `server/modules/git/ai.js` |
| Git | A worktree is made from a remote branch or a pull request; you fetch, pull or push | The remotes of the repository | What git sends, with your credentials | Use a local base branch | `server/lib/provision.js`, `server/lib/worktree.js`, `server/modules/git/remote.js` |
| Pull requests and issues | You open them; checks that are running are read again every 20 seconds while they are on screen | GitHub, through `gh` | What `gh` sends, with your account; what you write in a pull request | Do not install `gh`, or sign it out | `server/modules/git/github.js`, `server/modules/git/forge/github.js`, `web/js/diff/prview.js` |
| Automations started by the forge | At the interval of the automation, once you make one | GitHub, through `gh` | The same | Disable the automation | `server/modules/automations/forge.js` |
| Installing or updating an agent | You open the installation (the newest version is asked, and a `HEAD` request finds out whether the hosts answer), and confirm it | The agent's vendor, the npm registry, `github.com` for PowerShell and Git, `nodejs.org` for a private Node | The IP address, and what npm or the vendor's installer sends | Do not install from ghostdev; `GHOSTDEV_AGENT_UPDATES=off` leaves out the `HEAD` requests | `server/lib/software/`, `server/lib/agent-setup/facts.js`, `server/lib/agent-setup/runtime.js` |
| Download from an address | You give one in the file explorer | That address | The IP address | `GHOSTDEV_FETCH_URL=false` | `server/lib/fetchurl.js` |
| Plugins from git | You install or update one | The address you gave | What git sends | Install from a folder | `server/modules/plugins/source.js` |
| Agent browser | An agent, or you, opens a page | The sites on your list; a list of documentation sites to begin with | What a browser sends | The list in Settings; `GHOSTDEV_BROWSER_BIN=off` | `server/modules/browser/policy.js`, `server/modules/browser/proxy.js` |
| Databases | You add a connection to another host and use it | That database | Your statements and the password of the connection | Remove it; `GHOSTDEV_DB=off` | `server/modules/database.js` |
| Dictation and talking to Ghost | You press the microphone, or turn on spoken replies | In many browsers, the browser's vendor | The audio; for some voices, the text to speak. It does not pass through ghostdev | Do not use it | `web/js/dictation/`, `web/js/assistant/voice.js` |

## Because of something you set up

All of these are off until then.

| What | When | To whom | What they get | Switch | Code |
|---|---|---|---|---|---|
| Push notifications | An agent needs you, once a device has turned them on | The push service of that browser (Google, Mozilla, Apple, Microsoft) | An encrypted message it cannot read, its size and time, the server's address. The message has the kind of notice and the workspace's name | The switch on the device; `GHOSTDEV_PUSH=false` | `server/modules/push.js`, `server/modules/push/` |
| Telegram bot and notices | With a bot token: you write to the bot, a session needs you, an agent sends a message or a file, a company reports, a provider's balance or cap needs you, or the machine is under pressure | Telegram, and everybody in the chats you list | Replies, parts of screens, files. Telegram can read them | No token; `GHOSTDEV_TELEGRAM_NOTIFY` is off by default; `GHOSTDEV_TELEGRAM_AGENT_NOTIFY=false` | `telegram/bot.js`, `server/modules/telegram-notify.js`, `server/modules/machine/telegram.js` |
| Remote access | With `GHOSTDEV_RELAY_URL`: all the time | The relay, which you host | Encrypted traffic, its size and time, the addresses of both sides | No `GHOSTDEV_RELAY_URL` | `server/modules/relay.js`, `server/modules/relay/` |
| Share links of artifacts | With links turned on: when somebody opens one | Whoever has the link | That page or document, and nothing else | The switch in the Artifacts panel; `GHOSTDEV_ARTIFACT_LINKS=off` | `server/modules/artifacts.js` |
| People and machines | You invite a person, or add or let in a machine | That person; that machine | What their role allows; what is needed to use the machine. Adding one by SSH copies ghostdev's server there | Remove them | `server/lib/people.js`, `server/lib/access.js`, `server/modules/machines.js`, `server/modules/machines/` |
| Proxmox statistics | With the variables set: every 5 seconds while the interface is in use | Your Proxmox host | The API token. Its certificate is not checked | `GHOSTDEV_PROXMOX_ENABLED` is off by default | `proxmoxProvider()` in `server/lib/stats.js` |

## Installing

The Windows installer downloads Microsoft's WebView2 when it is missing (`webviewInstallMode` in `desktop/shell/src-tauri/tauri.conf.json`). `install/install.sh` downloads ttyd from GitHub and packages from the distribution. The Docker image is built from the sources its `Dockerfile` names.

The desktop shell contains Tauri's updater, which only runs the installer of a package that ghostdev's server has already downloaded: it asks nobody (`install()` in `desktop/shell/src-tauri/src/main.rs`).

## What stays

Workspaces, tasks, messages, activity, checkpoints, uploaded files, artifacts, connections and keys are files of the state directory (`~/.ghostdev`, or `GHOSTDEV_STATE_DIR`), readable by the user ghostdev runs as. So are the keys, use and cost of model providers (`server/lib/providers/`), the servers of the MCP hub with their variables and headers, the plans and reports of companies, and the incidents of the [resource guard](../machine-guard.md) (`server/lib/guard/incidents.js`), which measures this machine and sends its readings nowhere but to the notices above. The interface keeps its preferences and unsent texts in the browser (`web/js/core/settings.js`, `web/js/chat/index.js`). The agents keep their own conversations in their own folders.

With the sign-in on, each request that changes something is recorded in `auth-audit.jsonl` in the state directory: who and which action, not what was typed or written (`server/lib/audit.js`).

What a support request contains is shown before it is copied, and copying is all that happens: `server/lib/about.js`, `web/js/settings/about.js`.
