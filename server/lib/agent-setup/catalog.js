'use strict';
// How each built-in agent CLI can be installed, beyond the one command in agents.js. Every value
// has its source and the date it was read in docs/research/agent-install.md.
//
// npm: the package, or null. engines: the Node range used when the registry cannot be asked (for
//   Copilot, whose package declares none, the one its documentation asks for).
// vendor: the vendor's own installer. command: { posix, win32 }, default the one of agents.js;
//   host: what must be reachable; needs: programs it stops without; node: it needs that Node too;
//   musl: false when it refuses musl systems.
// prefer: the order in which ways are tried. brew, winget: names for a copy installed that way.
// lands: folder the installer puts the command in ("~" is the home folder).
// mb: free space the installation needs, measured from package sizes and rounded up.
// scripts: the npm package needs its postinstall step (npm 12 skips it unless allowed).
//
// What lib/software needs to install it and keep it up to date:
// managed: how a version of it gets into a folder of ghostdev's own: 'npm' (its package), 'archive'
//   (the vendor's build, with the checksum the vendor publishes) or null, when only the vendor's own
//   installer knows how: that one is downloaded to a file and run.
// notes: the vendor's release notes. env: what stops the copy ghostdev keeps from updating itself;
//   defaults: { variable, path }: the same for a CLI that is only told so in a settings file.
// selfUpdates: the origins (facts.js) of copies that update themselves.
// vendor.env, vendor.args: for its installer to run without questions. vendor.files: the commands
//   it puts in `lands`, kept aside while it is replaced.
const QWEN = 'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone';

const CATALOG = {
  claude: {
    npm: '@anthropic-ai/claude-code', engines: '>=18.0.0', scripts: true, prefer: ['vendor', 'npm'], brew: '--cask claude-code', winget: 'Anthropic.ClaudeCode', mb: 700,
    managed: 'npm', notes: 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md', env: { DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1' }, selfUpdates: ['unknown', 'npm'],
    vendor: { host: 'downloads.claude.ai', lands: { posix: '~/.local/bin', win32: '~\\.local\\bin' } },
    docs: 'https://code.claude.com/docs/en/troubleshoot-install'
  },
  codex: {
    npm: '@openai/codex', engines: '>=16', prefer: ['vendor', 'npm'], brew: '--cask codex', mb: 500,
    managed: 'npm', notes: 'https://github.com/openai/codex/releases', selfUpdates: [],
    vendor: { host: 'chatgpt.com', env: { CODEX_NON_INTERACTIVE: '1' }, lands: { posix: '~/.local/bin', win32: '%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin' } },
    docs: 'https://github.com/openai/codex#readme'
  },
  gemini: {
    npm: '@google/gemini-cli', engines: '>=20', prefer: ['npm'], brew: 'gemini-cli', mb: 400,
    managed: 'npm', notes: 'https://github.com/google-gemini/gemini-cli/releases', selfUpdates: ['npm'],
    defaults: { variable: 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH', path: { linux: '/etc/gemini-cli/system-defaults.json', win32: 'C:\\ProgramData\\gemini-cli\\system-defaults.json' } },
    docs: 'https://geminicli.com/docs/get-started/installation/'
  },
  opencode: {
    npm: '@opencode/cli', engines: null, scripts: true, npmWindows: false, prefer: ['vendor', 'npm'], brew: 'anomalyco/tap/opencode-v2', mb: 400,
    managed: 'npm', notes: 'https://github.com/anomalyco/opencode/releases', selfUpdates: [],
    vendor: { host: 'opencode.ai', needs: ['tar'], lands: { posix: '~/.opencode/bin' } },
    docs: 'https://opencode.ai/docs/'
  },
  copilot: {
    npm: '@github/copilot', engines: '>=22', prefer: ['vendor', 'npm'], brew: '--cask copilot-cli', winget: 'GitHub.Copilot', mb: 500,
    // COPILOT_AUTO_UPDATE is on no page of GitHub's that was found; --no-auto-update is.
    managed: 'npm', notes: 'https://github.com/github/copilot-cli/releases', env: { COPILOT_AUTO_UPDATE: 'false' }, selfUpdates: ['unknown', 'npm'],
    vendor: { host: 'github.com', needs: ['tar'], lands: { posix: '~/.local/bin', win32: '%LOCALAPPDATA%\\Microsoft\\WinGet\\Links' } },
    docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli'
  },
  qwen: {
    npm: '@qwen-code/qwen-code', engines: '>=22.0.0', prefer: ['vendor', 'npm'], brew: 'qwen-code', mb: 700,
    managed: 'npm', notes: 'https://github.com/QwenLM/qwen-code/releases', selfUpdates: ['unknown', 'npm'],
    defaults: { variable: 'QWEN_CODE_SYSTEM_DEFAULTS_PATH', path: { linux: '/etc/qwen-code/system-defaults.json', win32: 'C:\\ProgramData\\qwen-code\\system-defaults.json' } },
    vendor: {
      command: { posix: `curl -fsSL ${QWEN}.sh | bash`, win32: `irm ${QWEN}.ps1 | iex` },
      host: 'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com', needs: ['tar'], lands: { posix: '~/.local/bin', win32: '%LOCALAPPDATA%\\qwen-code\\bin' }
    },
    docs: 'https://github.com/QwenLM/qwen-code#installation'
  },
  kiro: {
    npm: null, prefer: ['vendor'], mb: 2048,
    managed: null, notes: 'https://kiro.dev/changelog/cli/', selfUpdates: [],
    vendor: { host: 'cli.kiro.dev', args: { posix: ['--force', '--no-modify-path'] }, files: ['kiro-cli', 'kiro-cli-chat', 'kiro-cli-term'], needs: ['unzip'], admin: 'win32', lands: { posix: '~/.local/bin', win32: '%ProgramFiles%\\Kiro-Cli' } },
    docs: 'https://kiro.dev/docs/getting-started/installation/'
  },
  pi: {
    npm: '@earendil-works/pi-coding-agent', engines: '>=22.19.0', npmArgs: ['--ignore-scripts'], prefer: ['vendor', 'npm'], mb: 300,
    managed: 'npm', notes: 'https://github.com/earendil-works/pi/releases', selfUpdates: [],
    vendor: { host: 'pi.dev', node: true, lands: { posix: '~/.local/bin', win32: '~\\.pi\\agent\\bin' } },
    docs: 'https://docs.earendil.com/pi/latest/quickstart'
  },
  antigravity: {
    npm: null, prefer: ['vendor'], mb: 500,
    managed: 'archive', notes: 'https://github.com/google-antigravity/antigravity-cli/releases', env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, selfUpdates: ['unknown'],
    vendor: { host: 'antigravity.google', musl: false, lands: { posix: '~/.local/bin', win32: '%LOCALAPPDATA%\\agy\\bin' } },
    docs: 'https://antigravity.google/docs/cli'
  }
};

module.exports = { CATALOG };
