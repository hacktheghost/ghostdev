# Programs ghostdev installs and keeps up to date

ghostdev installs the agent CLIs itself, and on Windows PowerShell 7 and Git too: one confirmation, no terminal, no command to copy. It then keeps what it installed up to date, and takes back a version that does not work.

Where: **Settings > Agents and accounts > Installed agents**, the setup page of the first run, the empty sidebar, and `ghostdev agents` ([below](#from-a-terminal)). Running the vendor's command yourself, in a terminal, is still possible under **Other ways** ([agent-updates.md](agent-updates.md)).

## Installing

1. The dialog says in one sentence what is downloaded, its version, from whom, and in which folder it goes; what stands in the way, if anything; and whether it will be kept up to date. Nothing has been downloaded yet.
2. **Install**. The steps are shown as they happen: Node when the agent needs a newer one, downloading, installing, checking that it starts, and then signing in, which is yours. Under **Details**: the files with their address and checksum, the exact command, and its output as it comes.
3. **Cancel** stops the download or the installer with everything it started, and deletes what had arrived. Closing the dialog does not stop it; the list of agents shows it.
4. At the end: the version that is installed and **Sign in**, or what went wrong in plain words, with what may help: again, another way, and last the command in a terminal.

One program is installed at a time. When the [resource guard](machine-guard.md) has no room (512 MB, and the level must allow it) the installation waits and says so; **Start anyway** is there for the user, never for an update that nobody asked for.

## What is run

The rule: a way without administrator rights that does not pipe a script from the network into a shell. ghostdev never runs `curl … | bash` or `irm … | iex` here.

| Program | Linux (and macOS) | Windows | Checked against |
|---|---|---|---|
| Claude Code, Codex, opencode, GitHub Copilot CLI, Qwen Code, Pi, Gemini CLI | npm package, one folder per version | the same | npm's integrity value (SHA-512) |
| Antigravity CLI | the vendor's archive | the vendor's archive | the SHA-512 in the vendor's manifest |
| Kiro CLI | the vendor's `install` script, downloaded to a file; that file is run with `bash … --force --no-modify-path` | the vendor's `install.ps1`, downloaded to a file; that file is run with `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File …`. It runs an MSI: Windows asks for an administrator | nothing: the vendor publishes no checksum. The SHA-256 of what was run is shown |
| PowerShell 7 | | `PowerShell-<version>-win-<x64/arm64>.zip` of its GitHub release, unpacked with Windows' own `tar.exe` | the SHA-256 GitHub gives for the file |
| Git | | `PortableGit-<version>-<64-bit/arm64>.7z.exe` of the Git for Windows release, run with `-y -o<folder>` | the same |
| Node, for an agent that needs a newer one | the archive of nodejs.org | the same | the published SHA-256 |

The npm command, on both systems:

```
npm install -g --prefix <state>/tools/managed/<agent>/<version folder> --cache <state>/tools/work/… --no-fund --no-audit --no-update-notifier --loglevel=http --foreground-scripts <package>@<version>
```

Pi adds `--ignore-scripts`, as its documentation says. With npm 12 or newer, packages that need their install step add `--allow-scripts=<package>`. npm runs on the machine's Node when that is in the range of the package, and on ghostdev's own Node 24 otherwise.

**Another way** for Claude Code, Codex, opencode, Copilot, Qwen Code and Pi is the vendor's installer, always as a file: its address, the address it was redirected to and its SHA-256 are under Details.

**Why not winget for PowerShell 7.** winget is Microsoft's first recommendation, but it is missing on Windows Server 2022 and earlier and on some company machines, installs the Store package since 7.6, and cannot keep the version before. The ZIP is the way Microsoft documents for having several versions side by side: no administrator, nothing in the registry, and going back is possible. Git's portable package was chosen for the same reasons. A copy you installed with winget, the Store, an MSI or its installer is **yours**: ghostdev shows its version, uses it, and offers to update it the same way.

Windows PowerShell and the Command Prompt come with Windows, which updates them; ghostdev only shows them.

## Where it goes

Below the state directory (`~/.ghostdev`, on Windows the application's data folder), in `tools/`:

| Folder | Content |
|---|---|
| `managed/<program>/` | One folder per version, at most two: the one in use and the one before. `versions.json` says which is which |
| `bin/` | A launcher for each program, which starts the version in use |
| `node/` | ghostdev's own Node, only when an agent needs it |
| `work/`, `backup/` | Downloads while they arrive; the files of an agent installed by a script, kept while it is replaced |

`bin/` comes first on the `PATH` of ghostdev's sessions, so what is installed is found without touching your own `PATH`, your shell profile or the registry. To use a program in other terminals, add that folder to your `PATH`. **Remove** deletes a program ghostdev installed (not while a session runs it); its settings and sign-in stay. Kiro CLI is removed with its own installer.

A new version is put in its own folder, checked and started once, and only then put in use, by writing one small file. Until that moment the version you had is untouched: an installation that fails, is cancelled or is cut by a power failure changes nothing, and its folder is deleted at the next start.

## Keeping it up to date

**Keep it up to date** is on for what ghostdev installed and off for what you installed. There is one switch for all and one per program. Turned on for a copy of yours, ghostdev keeps a copy of its own beside it and uses that one; yours is not changed.

- **When.** Once a day, at a moment that differs per installation (20 to 28 hours after the last look, and 3 to 15 minutes after a start when one is due), and with **Check now**.
- **Not now.** An update nobody asked for waits while the guard is above normal or a heavy command runs. On a metered connection (NetworkManager on Linux, the network cost on Windows) and without a network it tries later, and says nothing.
- **Agents at work.** An agent in the middle of a turn, or waiting for your answer, is never updated under its feet: the update waits. Open sessions keep the version they started with, and new ones get the new one; the list says how many still run the older one. For a program that can only be changed where it is (a script, or your own copy), sessions cannot be started during the change.
- **Missions, crews, companies and automations** that would start an agent while it is being updated wait for the update to end. When that takes too long (90 seconds for a mission, 15 minutes for an automation) the start is refused with that reason (`machine.agentUpdating`), and crews and companies try again by themselves.
- **A version that does not start** never comes into use, or is taken back. It is tried three times at most, and then left until a newer one comes out.
- **What you are told.** A quiet notice with the two versions and a link to what changed; a notice that asks for attention when an update failed for another reason than the network, which also goes to Telegram if its notices are on. The number of waiting updates is on **Settings > Agents and accounts**. The history lists every change, also those that ghostdev did not make.
- **Yours to decide.** **Update now**, **Skip this version**, **Go back** to the version before (which skips the one you left), **Pause updates** for all.

**A CLI that updates itself** is not fought. Claude Code, Copilot, Qwen Code and Antigravity do that when you installed them with their own installer, and then the list says "It updates itself" and offers nothing. In the copies ghostdev keeps, the CLI's own updater is turned off with the setting its vendor documents, because two updaters would break the way back:

| Agent | Setting in ghostdev's copy |
|---|---|
| Claude Code | `DISABLE_UPDATES=1` |
| GitHub Copilot CLI | `COPILOT_AUTO_UPDATE=false`. Not confirmed: the documented form is the flag `--no-auto-update` |
| Gemini CLI, Qwen Code | `general.enableAutoUpdate: false` in a file of system defaults, which your own settings can override |
| Antigravity CLI | `AGY_CLI_DISABLE_AUTO_UPDATE=true` |

Codex, Pi and Kiro CLI update only when they are told to. opencode has an `update` setting of its own (`disable`, `notify`, `auto`) in your configuration, which ghostdev leaves as it is.

`GHOSTDEV_AGENT_UPDATES=off` turns off every look for a new version and every update by itself. Installing and updating by hand still work: they ask for the newest version when you open the dialog.

## Who may

Only the **Owner** installs, updates, goes back, removes or changes these settings: editors, viewers, other ghostdev machines and requests with an agent's token are refused. A phone paired through the relay sees the state and is refused every change (`software.fromPhone`), even though it is the Owner's: a stolen phone should not be able to put programs on the computer without a trace. This limits what a tap can do, and is not a wall: a paired phone has a shell ([SECURITY.md](SECURITY.md#programs-ghostdev-installs)). An agent can list versions with `ghostdev agents`, and nothing else.

The browser sends only the program's id, `install` or `update`, and the name of a way. Addresses and commands come from the server's own list (`server/lib/agent-setup/catalog.js`, `server/lib/software/sources.js`).

## From a terminal

`ghostdev agents` does the same from a terminal outside ghostdev ([agent-cli.md](agent-cli.md#not-for-agents-installing-agents)):

```
ghostdev agents                       what is installed, and what is newer
ghostdev agents install qwen          with each step; Ctrl-C cancels
ghostdev agents update                everything ghostdev keeps up to date
ghostdev agents versions qwen         in use, before, and the history
ghostdev agents rollback qwen
```

## Behind a proxy

`HTTPS_PROXY` and `NO_PROXY` of the server are respected: npm reads them itself, and the other downloads go through `curl`. A registry set in your npm configuration is used by npm; the question for the newest version goes to `registry.npmjs.org`.

## What was tried, and what was not

Tried on Linux with stand-ins for npm, Node, the registry and the vendors' servers: every way, cancelling, failures, updates by the schedule, versions that do not start, and going back (`server/test/software-e2e.test.js`, `software-units.test.js`, `scripts/ui-software-check.mjs`). The Windows command lines are tested from Linux (`server/test/software-units.test.js`).

A CI step on Windows (`server/test/software-real.test.js`) installs PowerShell 7, Git, Pi and Antigravity CLI for real, into a temporary folder; it had not run yet when this was written.

Not tried: a real vendor’s package on Linux or macOS, and the other agents anywhere. PortableGit's silent switches (`-y -o`) are widely used and not in its documentation.

Read on 2026-12-31 for this page: [Installing PowerShell on Windows](https://learn.microsoft.com/powershell/scripting/install/install-powershell-on-windows), the releases of [PowerShell](https://github.com/PowerShell/PowerShell/releases) and [Git for Windows](https://github.com/git-for-windows/git/releases), [Claude Code setup](https://code.claude.com/docs/en/setup), the configuration pages of [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md) and [Qwen Code](https://github.com/QwenLM/qwen-code), [Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), [opencode](https://opencode.ai/docs/config/), [Antigravity CLI](https://antigravity.google/docs/cli), and the install scripts of Antigravity, Kiro and Codex (read, not run). The sources per agent are in [research/agent-install.md](research/agent-install.md).

## API

`GET /software`, `GET /software/plan`, `POST /software/install|cancel|dismiss|rollback|remove|settings|check` and the event `software`: [api.md](api.md#programs).

Code: `server/lib/software/` (index: what may be asked and one job at a time; ways: npm, archive, script, the user's own copy; versions, backup, download, sources, updates), `web/js/settings/software-*.js`, `web/js/setup/`.
