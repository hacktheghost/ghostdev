# Installing the agent CLIs: what each vendor documents, and what ghostdev does

Read on **2026-12-29**: the vendors' documentation, their install scripts (downloaded and read, not run) and the `latest` entry of each package on `registry.npmjs.org`. Real vendor installers were not tried on any system, so "failure modes" are what the pages and scripts say, plus the one failure that was reported to us. The choices live in `server/lib/agent-setup/catalog.js`; what the user sees is in [agent-updates.md](../agent-updates.md).

This page is about the command a user runs in a terminal. What ghostdev installs by itself, and why it chose those ways, is in [software.md](../software.md#what-is-run).

## The reported failure

`npm install -g @qwen-code/qwen-code@latest` on Debian with the distribution's Node 20.19.2 and npm 9.2.0 fails twice over: the package asks for Node `>=22.0.0` (`EBADENGINE`, a warning), and npm's global folder, `/usr/local/lib/node_modules`, belongs to root (`EACCES`). Any CLI installed with npm can hit both. The installers that need neither npm nor root avoid both, so they are preferred.

## Rule

1. The vendor's own installer, when it writes to the home folder and needs no Node of the machine.
2. npm in its usual folder, when that is writable and Node is in the package's range.
3. npm with a prefix of ghostdev's (`<state>/tools/npm`), when only the folder is in the way.
4. npm on a private Node (`<state>/tools/node`), when Node is missing or too old. Asked first.

Never `sudo`, never a change to the system's Node, npm configuration or shell profile by ghostdev. (Some vendor installers edit the shell profile themselves.) An update goes the way the copy came: its own updater, npm in the same prefix, Homebrew, Volta or Bun.

## Per CLI

| CLI | Documented ways | Needs | Lands in | Chosen |
|---|---|---|---|---|
| Claude Code | script (recommended), Homebrew, WinGet, apt/dnf/apk, npm | script: curl or wget. npm: Node 18+ | `~/.local/bin`; Windows `%USERPROFILE%\.local\bin` | script, then npm |
| Codex | script, Homebrew, npm | script: curl or wget, tar, a SHA-256 tool. npm: Node 16+ | `~/.local/bin`; Windows `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` | script, then npm |
| Gemini CLI | npm, Homebrew, MacPorts, conda | Node 20+ | npm prefix | npm |
| opencode | script, Homebrew, npm; ZIP on Windows | script: curl, tar. The npm package declares no range | `~/.opencode/bin` | script, then npm; nothing on Windows |
| GitHub Copilot CLI | script, WinGet, Homebrew, npm | script: curl or wget, tar. npm: Node 22+ (documentation; the package declares none) | `~/.local/bin` | script (WinGet on Windows), then npm |
| Qwen Code | standalone script (recommended), npm, Homebrew | script: curl, tar, brings its own Node. npm: Node 22+ | `~/.local/bin`; Windows `%LOCALAPPDATA%\qwen-code\bin` | script when its host answers, then npm |
| Kiro CLI | script; Windows: script that runs an MSI | curl or wget, **unzip**, sha256sum, about 2 GB of temporary space, glibc 2.34+ or the musl build | `~/.local/bin`; Windows `C:\Program Files\Kiro-Cli` (administrator) | script |
| Pi | script, npm with `--ignore-scripts` | Node 22.19+ and npm, for both | `~/.pi/agent`, command in `~/.local/bin` or npm prefix | script when Node is new enough, else npm on the private Node |
| Antigravity CLI | script | curl or wget; refuses musl | `~/.local/bin/agy`; Windows `%LOCALAPPDATA%\agy\bin` | script |

Registry on that date: `@anthropic-ai/claude-code` 2.1.358 (`>=18.0.0`), `@openai/codex` 0.180.0 (`>=16`), `@google/gemini-cli` 0.74.1 (`>=20`), `@opencode/cli` 2.7.0 (none), `@github/copilot` 1.0.129 (none), `@qwen-code/qwen-code` 0.34.0 (`>=22.0.0`), `@earendil-works/pi-coding-agent` 1.12.0 (`>=22.19.0`). ghostdev reads the range from the registry (cached 6 hours) and falls back to these.

## Failure modes worth knowing

- **Claude Code:** the page has a long table: an HTML page instead of the script (region or proxy, 403), `Killed` for lack of memory, `EBUSY`/`ENOTEMPTY` with npm, "running scripts is disabled" on Windows. It says not to use `sudo npm install -g`. The npm package needs its postinstall step, which npm 12 skips unless allowed; ghostdev adds `--allow-scripts=<package>` for npm 12 and later.
- **Codex:** the script offers to remove an npm or Homebrew copy, and edits the shell profile.
- **Copilot:** the script may ask on the terminal whether to edit PATH. The standalone binary needs the OpenSSL runtime on Linux.
- **Qwen Code:** the standalone script and its archives are on `qwen-code-assets.oss-cn-hangzhou.aliyuncs.com`. On the network this was written on, DNS filtering answers `::` for that host. ghostdev asks the host before choosing, and uses npm when it does not answer.
- **Pi:** without a suitable Node its script offers a package manager with `sudo` or a Node of its own; ghostdev does not send anybody there. It refuses to run when another global copy cannot be written.
- **Antigravity:** ends with status 0 and a notice when it is already installed.
- **opencode:** no update command is documented; processors without SSE4.2 need another build. Its page says Windows package managers are not supported.

## The private Node

`https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt` names the newest 24 and the SHA-256 of each archive; 22 and 26 are used when a package's range excludes 24. On this date: v24.24.0, v22.24.0, v26.15.1, all LTS lines; about 57 MB for Linux x64. The server answers range requests, so a download that was cut continues.

The archive is compared with the published SHA-256 over HTTPS. The **signature** of `SHASUMS256.txt` is not checked: that needs the release team's keys and a PGP implementation. It protects against a damaged or swapped archive, not against a compromised nodejs.org.

Official builds need a recent glibc; on an older system the downloaded Node does not start, and it is removed with that explanation. musl builds exist for x64 only.

## Sources

[Claude Code setup](https://code.claude.com/docs/en/setup) and [installation troubleshooting](https://code.claude.com/docs/en/troubleshoot-install) · [Codex](https://github.com/openai/codex) · [Gemini CLI installation](https://geminicli.com/docs/get-started/installation/) · [opencode](https://opencode.ai/docs/) · [Copilot CLI installation](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) · [Qwen Code](https://github.com/QwenLM/qwen-code) and its `scripts/installation/INSTALLATION_GUIDE.md` · [Kiro CLI installation](https://kiro.dev/docs/getting-started/installation/) · [Pi quickstart](https://docs.earendil.com/pi/latest/quickstart) · [Antigravity CLI](https://antigravity.google/docs/cli) · [Node.js releases](https://nodejs.org/dist/)
