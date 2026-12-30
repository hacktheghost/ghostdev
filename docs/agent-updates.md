# Agent CLI versions, updates and installation

ghostdev shows which version of each built-in agent CLI is installed, whether a newer one has been published, and opens a terminal with the vendor's install or update command typed. It never installs or updates anything by itself.

Where: **Settings > Agents and accounts > Installed agents**. Each built-in agent shows its installed version, an "Update available" notice when the registry has a newer one, and an **Install** or **Update** button. On a machine where no agent CLI is found, the empty sidebar offers **Install an agent**, which opens the same dialog.

## What happens when you press Install or Update

1. The server looks at the machine and picks a way that can work there ([below](#before-the-check)). The dialog shows what it found, how it is avoided, and the exact command.
2. On confirmation the server opens a terminal session named `g-setup-<agent>` in your home folder, with the same `PATH` it looked at, and types the command on its prompt. **It does not press Enter.** The session opens as a tab, like any other terminal.
3. You read the line, edit it if you want, and press Enter yourself. Behind the command there is a `printf` (PowerShell: a string) that prints `[ghostdev] exit <status>`: that line on the screen is how ghostdev knows it ended. Without it (you removed it, or you closed the terminal) nothing is claimed; what is installed is looked at again when the terminal closes or with **Check again**.
4. A card says how it ended ([below](#after-the-card)). The list of agents is brought up to date at once.

Rules the server keeps:

- No installation runs in the background, and none runs without you pressing Enter in a terminal you can see.
- No command uses `sudo`, `doas` or `runas`. A catalogue entry that contained one would not be offered.
- The browser sends only the agent's id, `install` or `update`, and the name of a way (`npm-user`…); the command line comes from the server's catalogue, never from the request.
- The only thing downloaded by the server itself is its private Node, and only after you press the button that says so.
- Custom agents have no install or update command.

Most install commands download a script from the vendor and pipe it to a shell. That is what the vendors document, and it is the reason the command is shown and left for you to run.

## Before: the check

Looked at before anything is typed, on Linux, macOS and Windows:

| What | When it is in the way |
|---|---|
| Node against the range the package declares (from the registry, or a table when it cannot be asked) | npm runs on ghostdev's own Node |
| npm's global folder can be written | npm installs into a folder of ghostdev's |
| The vendor's host, the npm registry, a proxy | another way when the vendor's host does not answer; blocked when none is left. A proxy is only pointed out |
| Programs the installer needs (`curl` or `wget`, `tar`, `unzip`) | another way, or blocked with the name of the program |
| Free space, sessions that run the agent now, whether the folder is on `PATH`, other copies and which one runs | pointed out |
| Windows: script policy, `.cmd` shims, an installer that needs an administrator; Linux: musl | pointed out, or another way |

The ways, in the order they are tried, and the reasons per CLI are in [research/agent-install.md](research/agent-install.md). An update goes the way the copy came: the CLI's own updater, npm in the same folder, Homebrew, Volta or Bun. A copy in a folder of root's is left there, and the new one is put where ghostdev finds it first.

### Folders of ghostdev's

Below the state directory (`~/.ghostdev/tools`), never outside it:

| Folder | Content |
|---|---|
| `npm/` | A prefix for `npm install -g` that needs no root |
| `node/` | ghostdev's own Node, only if you accept the download: about 60 MB from nodejs.org, compared with the published SHA-256 (the signature of that list is not checked), continued when it was cut, removed when it does not match or does not start |
| `node-cli/`, `bin/` | The CLIs installed on that Node, and a launcher for each. A launcher starts its CLI on that Node and leaves `PATH` alone, so what the agent runs still finds the machine's own Node |

`bin/` and `npm/bin/` come first on the `PATH` of ghostdev's sessions, **not** of your other terminals: add them to your shell's `PATH` if you want the CLI there too. **Remove** in the agents dialog deletes the Node and the CLIs on it (not while a session runs one). Deleting `~/.ghostdev/tools` removes everything.

## After: the card

ghostdev runs the CLI's version command: only an answer counts as installed. Otherwise the card has the cause in plain words (no permission, Node too old, no connection, proxy, certificate, refused or not found, disk full, checksum, a missing program, script policy, a file in use, out of memory, wrong processor or system library, installed but not where ghostdev looks), what can be done about it, the command, the vendor's guide, and the end of the terminal's output. **Copy details** takes the output with passwords in addresses removed. An error it does not know is shown as such, with those last lines.

A button never runs anything: it opens the same dialog with the other way.

## Installed, cannot run

An agent whose command is found and does not start (its Node is too old, the binary is for another system) shows that instead of a version, with the reason, its path and **Repair**. The version shown is always the one of the copy that sessions run. Besides `PATH`, agents are looked for in the installers' folders and in those of npm, nvm, fnm, Volta, asdf, mise and Bun.

## The update check

The installed version comes from running the CLI's own version command (5 second limit, cached for 5 minutes; **Check again** reads it again).

The newest version is one request per installed agent: `GET https://registry.npmjs.org/<package>/latest`, the public npm registry the vendor publishes to. The request carries the package name and an `accept` header. It carries no cookie, no token, no installed version and nothing else about you or the machine (the registry sees the server's IP address, as with any request). Answers are cached for 6 hours, 15 minutes after a failure; the limit is 5 seconds and 512 KB, and redirects are not followed. Agents that are not installed are not looked up. A registry that fails means "unknown": no update is announced.

`GHOSTDEV_AGENT_UPDATES=off` turns the check off: no request leaves the server, and installed versions are still shown. See [configuration](configuration.md).

Limits to know:

- "Newest" is the npm release. An agent installed another way (native installer, Homebrew, WinGet) may follow a different channel, so the notice can be slightly ahead of or behind what its own updater offers.
- Kiro CLI and Antigravity CLI publish to no public registry that was found; their installed version is shown and no update is announced.
- A version is compared by its numbers only (`2.1.0-beta` equals `2.1.0`).
- How a copy was installed is read from its path. A copy it cannot tell gets the CLI's own update command; the line in the terminal can be edited before you press Enter.
- A terminal that was open when the server restarted is no longer watched: use **Check again**.

## The catalogue

The vendors' commands, declared in the `setup` field of each built-in agent in `server/lib/agents.js`; the other ways are in `server/lib/agent-setup/catalog.js`. Every value was read on the vendor's documentation or official repository on 2026-12-29; nothing was installed or run to check it. A value that could not be verified there is left empty and nothing is offered for it.

| Agent | Installed version | Newest (npm) | Install (macOS, Linux) | Install (Windows, PowerShell) | Update |
|---|---|---|---|---|---|
| Claude Code | `claude --version` | `@anthropic-ai/claude-code` | `curl -fsSL https://claude.ai/install.sh \| bash` | `irm https://claude.ai/install.ps1 \| iex` | `claude update` |
| Codex | `codex --version` | `@openai/codex` | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh` | `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 \| iex"` | `codex update` |
| Gemini CLI | `gemini --version` | `@google/gemini-cli` | `npm install -g @google/gemini-cli` | same | `npm install -g @google/gemini-cli@latest` |
| opencode | `opencode --version` | `@opencode/cli` | `curl -fsSL https://opencode.ai/v2/install \| bash` | none (ZIP download only) | none |
| GitHub Copilot CLI | `copilot version` | `@github/copilot` | `curl -fsSL https://gh.io/copilot-install \| bash` | `winget install GitHub.Copilot` | `copilot update` |
| Qwen Code | `qwen --version` | `@qwen-code/qwen-code` | `npm install -g @qwen-code/qwen-code@latest` | same | `npm install -g @qwen-code/qwen-code@latest` |
| Kiro CLI | `kiro-cli --version` | none | `curl -fsSL https://cli.kiro.dev/install \| bash` | `irm 'https://cli.kiro.dev/install.ps1' \| iex` | `kiro-cli update` |
| Pi | `pi --version` | `@earendil-works/pi-coding-agent` | `curl -fsSL https://pi.dev/install.sh \| sh` | `powershell -c "irm https://pi.dev/install.ps1 \| iex"` | `pi update` |
| Antigravity CLI | `agy --version` | none | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `irm https://antigravity.google/cli/install.ps1 \| iex` | `agy update` |

Sources: Claude Code [setup](https://code.claude.com/docs/en/setup); Codex [README](https://github.com/openai/codex) and [CLI reference](https://developers.openai.com/codex/cli/reference); Gemini CLI [README, FAQ and CLI reference](https://github.com/google-gemini/gemini-cli); opencode [docs](https://opencode.ai/docs/); Copilot CLI [installation](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) and [command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference); Qwen Code [README and docs](https://github.com/QwenLM/qwen-code); Kiro CLI [installation](https://kiro.dev/docs/getting-started/installation/); Pi [quickstart](https://pi.dev/docs/latest/quickstart); Antigravity CLI [docs](https://antigravity.google/docs/cli).

Notes on single entries:

- **opencode, update:** `opencode upgrade` exists in its source code but is on no documentation page, so no update command is offered. The docs describe automatic updates through its `update` setting.
- **Codex, version:** `codex --version` is named in the repository's issue template, not on a documentation page. `codex update` applies "when the installed release supports self-update"; otherwise rerun the install command.
- **Gemini CLI and Qwen Code:** both also document a self-update command (`gemini update`, `qwen update`); the npm command is used because it is the documented way for an npm installation, which is how these two are installed from here. Qwen Code's README lists a standalone installer first, which brings its own Node; it is used when the storage domain it is on can be reached, and npm otherwise.
- **Gemini CLI, replaced for personal accounts:** read on 2026-12-29, the [README of its repository](https://github.com/google-gemini/gemini-cli) says free individual access and the Google AI Pro and Ultra plans "moved to Antigravity CLI on June 18, 2026", and that it is now for Gemini Code Assist Standard and Enterprise licences and Code Assist for GitHub on Google Cloud, whose access "remains unchanged"; the banner of [its documentation](https://geminicli.com/docs/) says the same of the unpaid tier and Google One. The npm package itself carries no deprecation mark. The entry is therefore marked `superseded: { by: 'antigravity', since: '2026-06-18' }`: `GET /agents/versions` reports it as `superseded: { by, name, since }`, and the agents dialog shows "Replaced" and one line of explanation where the Install button would be ([wide](qa/img/agent-superseded-1440.png), [phone](qa/img/agent-superseded-390.png)). A Gemini CLI that is installed keeps its version, its update notice and its Update button, and `POST /agents/setup` still accepts `install` for it: an organisation with a licence can ask for it, it is only no longer suggested.
- **Kiro CLI, Pi, Claude Code:** the update command is for installer installations; package-manager installations update through the package manager.
- **Windows:** the commands are PowerShell lines, and the setup terminal is PowerShell whatever the default shell is.

## API

`GET /agents/versions`, `GET /agents/preflight`, `GET /agents/setup-state`, `POST /agents/setup`, `POST /agents/setup-dismiss` and `POST /agents/runtime`: see [api.md](api.md#agents-projects-workspaces).

## Testing

`server/test/agent-setup-units.test.js` checks the plan per agent on three platforms, and the reading of failures, on machines that are written down. `server/test/agent-setup-e2e.test.js` plays the reported failure on a real server and terminal with a stand-in `node`, `npm`, registry and nodejs.org (`helpers/fake-npm.js`), including the download with a good and a bad checksum. It presses Enter only after making sure that the `npm` of the terminal is the stand-in. `scripts/ui-stack.sh --fake-npm` gives the same machine to the interface, and `scripts/ui-agent-install-check.mjs` walks it. `server/test/agent-versions.test.js` never presses Enter.

Test-only variables: [configuration](configuration.md#variables-ghostdev-sets-itself). What was never tried: a real vendor installer from ghostdev, and any of this on a real macOS or Windows.
