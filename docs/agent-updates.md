# Agent CLI versions, updates and installation

ghostdev shows which version of each built-in agent CLI is installed, whether a newer one has been published, and opens a terminal with the vendor's install or update command typed. It never installs or updates anything by itself.

Where: **Settings > Manage agents**. Each built-in agent shows its installed version, an "Update available" notice when the registry has a newer one, and an **Install** or **Update** button. On a machine where no agent CLI is found, the empty sidebar offers **Install an agent**, which opens the same dialog.

## What happens when you press Install or Update

1. A dialog shows the exact command and asks for confirmation.
2. On confirmation the server opens a terminal session named `g-setup-<agent>` with your default shell, in your home folder, and types the command on its prompt. **It does not press Enter.** The session opens as a tab, like any other terminal.
3. You read the line, edit it if you want, and press Enter yourself. Close the session when you are done, then press **Check again** in the agents dialog.

Rules the server keeps:

- No command runs in the background, and none runs without you pressing Enter in a terminal you can see.
- No command uses `sudo`, `doas` or `runas`. A catalogue entry that contained one would not be offered.
- The browser sends only the agent's id and `install` or `update`; the command line comes from the server's catalogue, never from the request.
- Custom agents have no install or update command.

Most install commands download a script from the vendor and pipe it to a shell. That is what the vendors document, and it is the reason the command is shown and left for you to run.

## The update check

The installed version comes from running the CLI's own version command (5 second limit, cached for 5 minutes; **Check again** reads it again).

The newest version is one request per installed agent: `GET https://registry.npmjs.org/<package>/latest`, the public npm registry the vendor publishes to. The request carries the package name and an `accept` header. It carries no cookie, no token, no installed version and nothing else about you or the machine (the registry sees the server's IP address, as with any request). Answers are cached for 6 hours, 15 minutes after a failure; the limit is 5 seconds and 512 KB, and redirects are not followed. Agents that are not installed are not looked up. A registry that fails means "unknown": no update is announced.

`GHOSTDEV_AGENT_UPDATES=off` turns the check off: no request leaves the server, and installed versions are still shown. See [configuration](configuration.md).

Limits to know:

- "Newest" is the npm release. An agent installed another way (native installer, Homebrew, WinGet) may follow a different channel, so the notice can be slightly ahead of or behind what its own updater offers.
- Kiro CLI and Antigravity CLI publish to no public registry that was found; their installed version is shown and no update is announced.
- A version is compared by its numbers only (`2.1.0-beta` equals `2.1.0`).
- The update button runs the CLI's own update command. If you installed the agent with a package manager, use that instead (`brew upgrade`, `winget upgrade`, `npm install -g <package>@latest`); the line in the terminal can be edited before you press Enter.

## The catalogue

Declared in the `setup` field of each built-in agent in `server/lib/agents.js`. Every value was read on the vendor's documentation or official repository on 2026-12-29; nothing was installed or run to check it. A value that could not be verified there is left empty and nothing is offered for it.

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
- **Gemini CLI and Qwen Code:** both also document a self-update command (`gemini update`, `qwen update`); the npm command is used because it is the documented way for an npm installation, which is how these two are installed from here. Qwen Code's README lists a standalone installer first, hosted on a storage domain; the npm command was preferred.
- **Gemini CLI, replaced for personal accounts:** read on 2026-12-29, the [README of its repository](https://github.com/google-gemini/gemini-cli) says free individual access and the Google AI Pro and Ultra plans "moved to Antigravity CLI on June 18, 2026", and that it is now for Gemini Code Assist Standard and Enterprise licences and Code Assist for GitHub on Google Cloud, whose access "remains unchanged"; the banner of [its documentation](https://geminicli.com/docs/) says the same of the unpaid tier and Google One. The npm package itself carries no deprecation mark. The entry is therefore marked `superseded: { by: 'antigravity', since: '2026-06-18' }`: `GET /agents/versions` reports it as `superseded: { by, name, since }`, and the agents dialog shows "Replaced" and one line of explanation where the Install button would be ([wide](qa/img/agent-superseded-1440.png), [phone](qa/img/agent-superseded-390.png)). A Gemini CLI that is installed keeps its version, its update notice and its Update button, and `POST /agents/setup` still accepts `install` for it: an organisation with a licence can ask for it, it is only no longer suggested.
- **Kiro CLI, Pi, Claude Code:** the update command is for installer installations; package-manager installations update through the package manager.
- **Windows:** the commands are PowerShell lines. The default shell of ghostdev on Windows is PowerShell; with another default shell (`GHOSTDEV_DEFAULT_SHELL`), start `powershell` in the terminal first.

## API

`GET /agents/versions` and `POST /agents/setup`: see [api.md](api.md#agents-projects-workspaces).

## Testing

The tests (`server/test/agent-versions.test.js`) use stand-in CLIs in a temporary folder and a registry on loopback; nothing real is installed, updated or asked. Two test-only variables make that possible, see [configuration](configuration.md#variables-ghostdev-sets-itself): `GHOSTDEV_AGENT_PATH` and `GHOSTDEV_AGENT_REGISTRY`. `scripts/ui-stack.sh --fake-clis` and `--no-clis` use the same ([docs/qa](qa/README.md)). The tests type the command and never press Enter.
