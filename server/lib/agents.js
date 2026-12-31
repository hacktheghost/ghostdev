'use strict';
// Agent registry: built-in CLIs, user-defined ones, and how each is started.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { HttpError } = require('./http');
const { which } = require('./exec');
const { cached, newId } = require('./util');
const { compareVersions } = require('./agent-versions');
const { trustArgs } = require('./agent-trust');
const { createTraits } = require('./agent-traits');
const { ownPath, managedOf } = require('./agent-setup/own-tools');

const MAX_PROMPT = 64 * 1024;
// Spaces and parentheses: Antigravity names its models by label.
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/[\]()@#+-]{0,100}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const FLAG_RE = /^flag:--?[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;
const PERMISSIONS = ['manual', 'auto', 'yolo'];
// Not one of the modes people choose from everywhere: how a reviewer starts (modules/handoff.js),
// with the `readOnly` trait of its CLI. Kept with the session, so a restart is read-only too.
const READ_ONLY = 'readonly';
const CONVERSATION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

// `setup` says how an agent CLI is installed and kept current (agent-versions.js); every value
// comes from the vendor's documentation, see docs/agent-updates.md. version: the arguments that
// print the installed version; latest: where the newest release is published; install and
// update: the command line shown to the user, one for every platform or { posix, win32 }.
// conversationArgs: { args, since } for a CLI that lets whoever starts it choose the id of the new
// conversation, and the first version that does: it is then known from the start which one to
// resume. An older version, or one that does not tell, is started without.
// A value that could not be verified is null or absent: nothing is offered for it.
// The other fields (provider, chat, log, screen, trust, modelSwitch, ...) say what the agent can
// do; they are described in agent-traits.js and nothing outside asks for an agent by name.
// superseded: { by: <agent id>, since: <date> } when the vendor replaced the CLI with another one.
// Qwen Code writes chats/<id>.jsonl in the folder of the project once something is said, and only
// <id>.runtime.json before that (seen with 0.34.0). true, false, or null when it has neither:
// its files are somewhere else (advanced.runtimeOutputDir), or gone.
function qwenKept(env, id) {
  const projects = P.join(env.QWEN_RUNTIME_DIR || env.QWEN_HOME || P.join(env.HOME || env.USERPROFILE || os.homedir(), '.qwen'), 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(projects); } catch (e) { return null; }
  const has = (suffix) => dirs.some((dir) => fs.existsSync(P.join(projects, dir, 'chats', id + suffix)));
  return has('.jsonl') ? true : has('.runtime.json') ? false : null;
}

const BUILTINS = [
  {
    id: 'claude', name: 'Claude Code', command: 'claude', args: [], promptArg: 'positional', resumeArgs: ['--continue'],
    // Used instead of resumeArgs when the conversation of the lost session is known.
    resumeSessionArgs: ['--resume', '{id}'],
    permissionModes: { manual: ['--permission-mode', 'manual'], auto: ['--permission-mode', 'auto'], yolo: ['--dangerously-skip-permissions'] },
    // code.claude.com/docs/en/cli-reference: a denied tool is not there at all, in any mode.
    readOnly: ['--permission-mode', 'manual', '--disallowedTools', 'Edit,Write,NotebookEdit'],
    modelArg: 'flag:--model', detect: 'claude-hooks', mcpArg: '--mcp-config',
    provider: 'anthropic', chat: 'claude', endOptions: true, usage: 'statusline', quit: '/exit',
    filePath: 'mention', // code.claude.com/docs/en/common-workflows: "Reference files and directories" with @
    features: { images: true, mcp: true, subagents: true, plan: true, sandbox: true, webSearch: true, imageGeneration: false },
    // The first message of its Agent SDK, which lists the models of the account. Without settings:
    // no hook of the user runs, and nothing is kept of the session.
    modelList: {
      args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources=', '--no-session-persistence', '--strict-mcp-config'],
      input: '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}\n', format: 'claude', account: true
    },
    // code.claude.com/docs/en/model-config: "/model <name>" also becomes the user's default.
    modelSwitch: { command: '/model {model}', savesDefault: true },
    setup: {
      version: ['--version'], latest: { npm: '@anthropic-ai/claude-code' },
      install: { posix: 'curl -fsSL https://claude.ai/install.sh | bash', win32: 'irm https://claude.ai/install.ps1 | iex' },
      update: 'claude update'
    }
  },
  {
    id: 'codex', name: 'Codex', command: 'codex', args: [], promptArg: 'positional', resumeArgs: ['resume', '--last'],
    resumeSessionArgs: ['resume', '{id}'],
    permissionModes: {
      manual: ['--sandbox', 'read-only', '--ask-for-approval', 'on-request'],
      auto: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'],
      yolo: ['--dangerously-bypass-approvals-and-sandbox']
    },
    readOnly: ['--sandbox', 'read-only', '--ask-for-approval', 'on-request'],
    modelArg: 'flag:--model', detect: 'activity',
    // Its rollout file (modules/chat/codex.js) has turns, tools, tokens and limits, but never a
    // request for approval: that is read from the screen. Texts from the snapshots of its
    // interface (codex-rs/tui, approval_modal_*.snap) at github.com/openai/codex.
    provider: 'openai', chat: 'codex', log: true, context: true, endOptions: true, quit: '/quit',
    // learn.chatgpt.com/docs/extend/mcp and config-reference (2026-12-31), not run here. No quotes: cmd.exe
    // takes none, and -c reads what is not TOML as plain text. Its own limit for a call is 60 s.
    // Streamable HTTP is there from 0.140.0 at the latest; an older one could refuse to start.
    mcpSince: '0.140.0',
    mcpArgs: ['-c', 'mcp_servers.ghostdev.url={url}', '-c', 'mcp_servers.ghostdev.env_http_headers.x-ghostdev-agent=GHOSTDEV_TOKEN', '-c', 'mcp_servers.ghostdev.tool_timeout_sec=600'],
    modelSwitch: { command: '/model', menu: true },
    modelList: { args: ['debug', 'models', '--bundled'], format: 'codex' }, usage: 'log',
    screen: {
      asks: [/^\s*Press enter to confirm or esc to cancel/im, /^\s*›\s*1\.\s*Yes\b/im],
      busy: [/\besc to interrupt\b/i],
      limit: [/You[’']ve hit your usage limit/i],
      prompt: '›'
    },
    setup: {
      // --version: from the `version` attribute of the command in its source, not from a documentation page.
      version: ['--version'], latest: { npm: '@openai/codex' },
      install: {
        posix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
        win32: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"'
      },
      update: 'codex update'
    }
  },
  {
    id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: [], promptArg: 'flag:--prompt-interactive', resumeArgs: ['--resume', 'latest'],
    permissionModes: { manual: ['--approval-mode', 'default'], auto: ['--approval-mode', 'auto_edit'], yolo: ['--approval-mode', 'yolo'] },
    readOnly: ['--approval-mode', 'plan'],
    modelArg: 'flag:--model', detect: 'activity',
    provider: 'google', quit: '/quit', trust: { args: () => ['--skip-trust'], unless: ['--skip-trust'] },
    setup: {
      version: ['--version'], latest: { npm: '@google/gemini-cli' },
      install: 'npm install -g @google/gemini-cli', update: 'npm install -g @google/gemini-cli@latest',
      // Google moved free individual access and the Google AI Pro and Ultra plans to Antigravity
      // CLI on 2026-06-18; Gemini Code Assist licences keep using Gemini CLI (its README and the
      // banner of its documentation, see docs/agent-updates.md). Installing it is no longer
      // suggested; one that is installed is still kept current.
      superseded: { by: 'antigravity', since: '2026-06-18' }
    }
  },
  {
    id: 'opencode', name: 'opencode', command: 'opencode', args: [], promptArg: 'flag:--prompt', resumeArgs: ['--continue'],
    permissionModes: { manual: [], auto: [], yolo: ['--auto'] },
    // Only `opencode run` and `opencode mini` take --model; the interface refuses it as an unknown
    // option (packages/cli/src/commands/commands.ts, 2026-12-29). There it is chosen with /models.
    modelArg: null, detect: 'activity',
    // Its conversations live in a database behind a shared server, not in a file that can be
    // followed: state is read from the screen. Texts from its interface (packages/tui) at
    // github.com/anomalyco/opencode.
    provider: 'opencode', modelSwitch: { command: '/models', menu: true }, modelList: { args: ['models'], format: 'lines' },
    screen: {
      asks: [/^\s*[│┃|]?\s*[△▲!]?\s*Permission required\b/im, /^\s*[│┃|]?\s*Reject permission\b/im],
      busy: [/\besc (?:again to )?interrupt\b/i]
    },
    setup: {
      version: ['--version'], latest: { npm: '@opencode/cli' },
      // `opencode upgrade` exists in its source but on no documentation page: not offered.
      install: { posix: 'curl -fsSL https://opencode.ai/v2/install | bash' }, update: null
    }
  },
  // Added from docs/research/agent-clis.md: every field has a source in the vendor's documentation,
  // none was run here. An agent only shows up when its command is installed.
  {
    id: 'copilot', provider: 'github', name: 'GitHub Copilot CLI', command: 'copilot', args: [], promptArg: 'flag:-i', resumeArgs: ['--continue'],
    // docs.github.com, copilot-cli-reference: --session-id resumes that session, or starts it when
    // there is none and it is a UUID. Since 1.0.51 (its changelog).
    conversationArgs: { args: ['--session-id', '{id}'], since: '1.0.51' }, resumeSessionArgs: ['--session-id', '{id}'],
    permissionModes: { manual: [], auto: [], yolo: ['--allow-all'] }, modelArg: 'flag:--model', detect: 'activity',
    readOnly: ['--mode', 'plan'],
    // docs.github.com, copilot-cli-reference (2026-12-31), not run here: for this session, on top of its own.
    mcpSince: '1.0.121', // the first version whose changelog names the option, among those read
    mcpArgs: ['--additional-mcp-config', '@{file}'], mcpEntry: { tools: ['*'] },
    setup: {
      version: ['version'], latest: { npm: '@github/copilot' },
      install: { posix: 'curl -fsSL https://gh.io/copilot-install | bash', win32: 'winget install GitHub.Copilot' },
      update: 'copilot update'
    }
  },
  {
    id: 'qwen', provider: 'qwen', name: 'Qwen Code', command: 'qwen', args: [], promptArg: 'flag:--prompt-interactive', resumeArgs: ['--continue'],
    // Both in `qwen --help` (0.34.0). --session-id is for a new one only, and must be a UUID; it is
    // in the published 0.12.0 and not in 0.10.0. --resume with an id that was not kept ends in an error.
    conversationArgs: { args: ['--session-id', '{id}'], since: '0.12.0' }, resumeSessionArgs: ['--resume', '{id}'], kept: qwenKept,
    permissionModes: { manual: ['--approval-mode', 'default'], auto: ['--approval-mode', 'auto-edit'], yolo: ['--approval-mode', 'yolo'] },
    readOnly: ['--approval-mode', 'plan'],
    modelArg: 'flag:--model', detect: 'activity',
    // The plan's weekly limit comes from its /usage screen (usage-qwen-screen.js), the rest from the
    // usage records its CLI writes (~/.qwen/usage/).
    usage: 'file', quit: '/quit', mcpArg: '--mcp-config', mcpSince: '0.25.1', // seen with 0.35.1; documented before 0.25.1
    features: { images: true, mcp: true, subagents: true, plan: true, sandbox: true, webSearch: true, imageGeneration: true },
    // docs/configuration/model-providers.md of 0.34.0: /model also writes model.name to its settings.
    modelSwitch: { command: '/model {model}', savesDefault: true },
    // The Agent Client Protocol: a session is opened and never spoken to. Nothing is recorded.
    modelList: { args: ['--acp', '--safe-mode', '--chat-recording=false'], format: 'acp', account: true },
    // The sentences a quota stop prints (docs/research/qwen-usage.md): its own "Quota exhausted:"
    // prefix, the discontinued free tier, DashScope's quota and rate-limit errors.
    screen: {
      limit: [/Quota exhausted:/i, /free tier has been discontinued/i, /allocated quota exceeded/i, /insufficient[_ ]quota/i, /requests rate limit exceeded/i, /rate limit reached/i]
    },
    setup: {
      version: ['--version'], latest: { npm: '@qwen-code/qwen-code' },
      install: 'npm install -g @qwen-code/qwen-code@latest', update: 'npm install -g @qwen-code/qwen-code@latest'
    }
  },
  {
    id: 'kiro', provider: 'kiro', quit: '/quit', name: 'Kiro CLI', command: 'kiro-cli', args: ['chat'], promptArg: 'positional', resumeArgs: ['--resume'],
    permissionModes: { manual: [], auto: [], yolo: ['--trust-all-tools'] }, modelArg: 'flag:--model', detect: 'activity',
    setup: {
      version: ['--version'], latest: null,
      install: { posix: 'curl -fsSL https://cli.kiro.dev/install | bash', win32: "irm 'https://cli.kiro.dev/install.ps1' | iex" },
      update: 'kiro-cli update'
    }
  },
  {
    id: 'pi', provider: 'pi', name: 'Pi', command: 'pi', args: [], promptArg: 'positional', resumeArgs: ['--continue'], permissionModes: null,
    // docs/cli.md of its repository: opens that session of the folder, or creates it. Since 0.76.0.
    conversationArgs: { args: ['--session-id', '{id}'], since: '0.76.0' }, resumeSessionArgs: ['--session-id', '{id}'],
    // docs/cli.md of its repository: an allowlist, without bash, edit and write.
    readOnly: ['--tools', 'read,grep,find,ls'],
    // docs/cli.md of its repository (2026-12-31), not run here: a text or the path of one. It has no MCP.
    mcpSince: '0.76.0', indexArgs: ['--append-system-prompt', '{index}'],
    modelArg: 'flag:--model', detect: 'activity',
    setup: {
      version: ['--version'], latest: { npm: '@earendil-works/pi-coding-agent' },
      install: { posix: 'curl -fsSL https://pi.dev/install.sh | sh', win32: 'powershell -c "irm https://pi.dev/install.ps1 | iex"' },
      update: 'pi update'
    }
  },
  {
    id: 'antigravity', name: 'Antigravity CLI', command: 'agy', args: [], promptArg: 'flag:--prompt-interactive', resumeArgs: ['--continue'],
    resumeSessionArgs: ['--conversation', '{id}'],
    permissionModes: { manual: [], auto: ['--mode', 'accept-edits'], yolo: ['--dangerously-skip-permissions'] },
    readOnly: ['--mode', 'plan'],
    modelArg: 'flag:--model', detect: 'activity',
    provider: 'google', chat: 'antigravity', log: true, quit: '/exit',
    // Session-only settings (agy --help): nothing is written to ~/.gemini.
    trust: { args: (dir) => ['--settings', JSON.stringify({ trustedWorkspaces: [dir] })], unless: ['--settings'] },
    modelSwitch: { command: '/model', menu: true, savesDefault: true }, modelList: { args: ['models'], format: 'lines', account: true }, usage: 'command',
    // Pasting an image into its terminal interface is on no page of its documentation.
    features: { images: null, mcp: true, subagents: true, plan: true, sandbox: true, webSearch: true, imageGeneration: true },
    setup: {
      version: ['--version'], latest: null,
      install: { posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', win32: 'irm https://antigravity.google/cli/install.ps1 | iex' },
      update: 'agy update'
    }
  },
  {
    id: 'shell', name: 'Shell', command: '', args: [], promptArg: 'none', resumeArgs: null, permissionModes: null,
    modelArg: null, detect: 'activity'
  }
];

const FAKE = {
  id: 'fake', name: 'Fake agent', command: process.execPath, args: [P.join(__dirname, '..', 'test', 'fake-agent.js'), '--agent'],
  promptArg: 'positional', resumeArgs: ['--resume'],
  permissionModes: { manual: ['--mode=manual'], auto: ['--mode=auto'], yolo: ['--mode=yolo'] }, readOnly: ['--mode=readonly'],
  modelArg: 'flag:--model', detect: 'activity', quit: 'quit'
};

function stringList(value, name, max = 64) {
  if (!Array.isArray(value) || value.length > max || !value.every((a) => typeof a === 'string' && a.length <= 4096 && !a.includes('\0'))) {
    throw new HttpError(400, `${name} must be a list of at most ${max} strings`, { code: 'agent.list', params: { field: name, max } });
  }
  return value.slice();
}

// Validates a user-defined agent; unknown fields are dropped.
function customDefinition(input) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 60) throw new HttpError(400, 'name is required (at most 60 characters)', { code: 'agent.name', params: { max: 60 } });
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  const bare = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(command);
  if (!command || command.length > 1024 || command.includes('\0') || !(bare || P.isAbsolute(command))) {
    throw new HttpError(400, 'command must be a program name or an absolute path (put arguments in args)', { code: 'agent.command', params: {} });
  }
  const promptArg = input.promptArg === undefined ? 'positional' : input.promptArg;
  if (!['positional', 'stdin', 'none'].includes(promptArg) && !FLAG_RE.test(promptArg)) {
    throw new HttpError(400, 'promptArg must be positional, stdin, none or flag:<option>', { code: 'agent.promptArg', params: {} });
  }
  if (input.modelArg && !FLAG_RE.test(input.modelArg)) throw new HttpError(400, 'modelArg must be flag:<option>', { code: 'agent.modelArg', params: {} });
  const detect = input.detect === undefined ? 'activity' : input.detect;
  if (!['activity', 'claude-hooks'].includes(detect)) throw new HttpError(400, 'detect must be activity or claude-hooks', { code: 'agent.detect', params: {} });
  let permissionModes = null;
  if (input.permissionModes) {
    permissionModes = {};
    for (const mode of PERMISSIONS) {
      if (input.permissionModes[mode] != null) permissionModes[mode] = stringList(input.permissionModes[mode], `permissionModes.${mode}`, 16);
    }
  }
  return {
    name, command, promptArg, detect, permissionModes,
    args: stringList(input.args || [], 'args'),
    resumeArgs: input.resumeArgs == null ? null : stringList(input.resumeArgs, 'resumeArgs', 16),
    modelArg: input.modelArg || null
  };
}

const flagName = (spec) => spec.slice('flag:'.length);
// "--flag=value" keeps a value that starts with "-" from being read as another option.
const withFlag = (flag, value) => (value.startsWith('-') && flag.startsWith('--') ? [`${flag}=${value}`] : [flag, value]);

// The name a CLI wants for `model`: a model provider's own differs from what people choose
// ("deepseek-flash[1m]" in Claude Code; lib/providers/drivers.js).
const cliModel = (def, model) => (def.modelNames && Object.prototype.hasOwnProperty.call(def.modelNames, model) ? def.modelNames[model] : model);

function checkOptions(def, { prompt, permission, model, resume, conversation }, traits = createTraits(BUILTINS)) {
  if (prompt != null && typeof prompt !== 'string') throw new HttpError(400, 'prompt must be a string', { code: 'agent.promptType', params: {} });
  const text = prompt && prompt.trim() ? prompt : null;
  if (text && (Buffer.byteLength(text) > MAX_PROMPT || text.includes('\0'))) throw new HttpError(400, 'prompt is too long (64 KB at most)', { code: 'agent.promptTooLong', params: { maxKb: 64 } });
  if (text && def.promptArg === 'none') throw new HttpError(400, `${def.name} does not take a prompt`, { code: 'agent.noPrompt', params: { agent: def.name } });
  if (permission === READ_ONLY) {
    if (!traits.trait(def, 'readOnly')) throw new HttpError(400, `${def.name} has no read-only mode`, { code: 'agent.noPermissionMode', params: { agent: def.name, permission } });
  } else if (permission != null && permission !== '') {
    if (!PERMISSIONS.includes(permission)) throw new HttpError(400, 'permission must be manual, auto or yolo', { code: 'agent.permission', params: { values: PERMISSIONS } });
    if (def.id !== 'shell' && !(def.permissionModes && def.permissionModes[permission])) {
      throw new HttpError(400, `${def.name} has no ${permission} permission mode`, { code: 'agent.noPermissionMode', params: { agent: def.name, permission } });
    }
  }
  if (model != null && model !== '' && (typeof model !== 'string' || !MODEL_RE.test(model))) throw new HttpError(400, 'invalid model name', { code: 'agent.model', params: {} });
  if (model && !def.modelArg) throw new HttpError(400, `${def.name} does not take a model`, { code: 'agent.noModel', params: { agent: def.name } });
  if (resume && !def.resumeArgs) throw new HttpError(400, `${def.name} cannot resume a conversation`, { code: 'agent.noResume', params: { agent: def.name } });
  // A conversation id that cannot be used is left out: the agent resumes its latest one.
  const known = resume && resumeKind(def, conversation) === 'conversation';
  return { prompt: text, permission: permission || null, model: model || null, resume: !!resume, conversation: known ? conversation : null };
}

// What asking `def` to resume gives: 'conversation' (this very one), 'latest' (the newest one
// of the folder) or 'new' (its CLI has no way to continue).
function resumeKind(def, conversation) {
  if (def && def.resumeSessionArgs && typeof conversation === 'string' && CONVERSATION_RE.test(conversation)) return 'conversation';
  return def && def.resumeArgs ? 'latest' : 'new';
}

// The argv (and stdin) that starts `def`. `options` come from checkOptions().
// newConversation: the id for a new conversation, for an agent that takes one.
function buildCommand(def, options, settingsFile, { pluginDir, trustedDir, newConversation = null, mcpFile = null, mcpUrl = '', indexFile = null } = {}, traits = createTraits(BUILTINS)) {
  if (def.id === 'shell') return { argv: [], stdin: null };
  const { prompt, permission, model, resume, conversation } = options;
  const resumeArgs = !resume ? (newConversation ? def.conversationArgs.args.map((a) => a.replace('{id}', newConversation)) : []) : conversation ? def.resumeSessionArgs.map((a) => a.replace('{id}', conversation)) : def.resumeArgs;
  // def.args may name a script or package ("npx x"), so everything else follows them.
  const argv = [...(def.start || [def.path]), ...def.args, ...resumeArgs];
  if (permission) argv.push(...(permission === READ_ONLY ? traits.trait(def, 'readOnly') : def.permissionModes[permission]));
  if (model) argv.push(...withFlag(flagName(def.modelArg), cliModel(def, model)));
  if (trustedDir && !settingsFile) argv.push(...trustArgs(def, trustedDir, traits.trait(def, 'trust')));
  // The MCP hub (modules/mcp-hub.js), for a CLI that takes it for this session only.
  if (mcpFile && traits.trait(def, 'mcpArg')) argv.push(traits.trait(def, 'mcpArg'), mcpFile);
  if (mcpFile && traits.trait(def, 'mcpArgs')) argv.push(...traits.trait(def, 'mcpArgs').map((a) => a.replace('{file}', () => mcpFile).replace('{url}', () => mcpUrl)));
  if (indexFile && traits.trait(def, 'indexArgs')) argv.push(...traits.trait(def, 'indexArgs').map((a) => a.replace('{index}', () => indexFile)));
  if (settingsFile) argv.push('--settings', settingsFile);
  // The ghostdev skill, for this session only: nothing is written to ~/.claude or the repository.
  if (settingsFile && pluginDir) argv.push('--plugin-dir', pluginDir);
  let stdin = null;
  if (prompt) {
    if (def.promptArg === 'positional') {
      if (def.endOptions || prompt.startsWith('-')) argv.push('--');
      argv.push(prompt);
    } else if (def.promptArg === 'stdin') stdin = prompt;
    else argv.push(...withFlag(flagName(def.promptArg), prompt));
  }
  return { argv, stdin };
}

// versionOf(def): the installed version of a built-in, or null (agent-versions.js).
// providers(): the model providers (lib/providers), each of which is an agent here; or null.
function createAgents({ cfg, store, resolvePath, versionOf = async () => null, providers = () => null }) {
  const builtins = (cfg.fakeAgent ? BUILTINS.concat(FAKE) : BUILTINS).map((d) => Object.assign({ builtin: true }, d));
  const custom = () => store.get('agents') || {};
  const found = new Map(); // command -> cached lookup
  const traits = createTraits(builtins);

  const provided = (id) => { const p = providers(); return p ? p.agent(id) : null; };
  const providerIds = () => { const p = providers(); return p ? p.ids().filter((id) => p.agent(id)) : []; };
  const get = (id) => builtins.find((d) => d.id === id) || provided(id) ||
    (Object.prototype.hasOwnProperty.call(custom(), id) ? Object.assign({ id, builtin: false }, custom()[id]) : null);

  // GHOSTDEV_AGENT_PATH (tests and the interface stack): agent commands are looked for in
  // these folders only, so the CLIs installed on the machine are neither found nor run.
  const only = cfg.env && typeof cfg.env.GHOSTDEV_AGENT_PATH === 'string' ? cfg.env.GHOSTDEV_AGENT_PATH : null;
  const searchPath = () => (only === null ? resolvePath() : ownPath(cfg).concat(only).join(P.delimiter));

  function lookup(command) {
    if (!found.has(command)) found.set(command, cached(30000, async () => which(command, await searchPath())));
    return found.get(command)();
  }

  // `trust` and `screen` hold functions and patterns, which mean nothing to a client.
  async function describe(def) {
    const { trust, screen, kept, conversationArgs, mcpSince, ...plain } = def;
    return Object.assign(plain, {
      provider: traits.trait(def, 'provider'), capabilities: traits.capabilities(def),
      available: def.id === 'shell' || !!(await lookup(def.command))
    });
  }

  return {
    get,
    // agent-traits.js: family(def), trait(def, name), capabilities(def).
    traits,
    cliModel,
    searchPath,
    forget: () => found.clear(),
    // Absolute path of a command or null; `fresh` forgets what was found before.
    locate(command, { fresh = false } = {}) {
      if (fresh) found.delete(command);
      return lookup(command);
    },
    builtins: () => builtins.slice(),
    builtin: (id) => builtins.find((d) => d.id === id) || null,
    // Is this id an agent's already, a provider's aside?
    taken: (id) => id === 'fake' || builtins.some((d) => d.id === id) || Object.prototype.hasOwnProperty.call(custom(), id),
    list: () => Promise.all(builtins.concat([...providerIds(), ...Object.keys(custom()).filter((id) => !provided(id))].map(get)).map(describe)),

    // Everything needed to start `id`; throws a 400 the user can act on.
    async prepare(id, options) {
      const def = typeof id === 'string' ? get(id) : null;
      if (!def) throw new HttpError(400, 'unknown agent', { code: 'agent.unknown', params: {} });
      const checked = checkOptions(def, options, traits);
      if (def.modelProvider) providers().admit(def.id); // no key, or its cap is reached
      let path = null;
      if (def.id !== 'shell') {
        path = await lookup(def.command);
        if (!path) {
          found.delete(def.command);
          throw new HttpError(400, `${def.name} is not installed (no "${def.command}" on PATH)`, { code: 'agent.notInstalled', params: { agent: def.name, command: def.command } });
        }
      }
      const resolved = Object.assign({ path }, def, { mcpEntry: traits.trait(def, 'mcpEntry') || undefined });
      // Windows: a version ghostdev keeps is started itself and not through its .cmd, so that
      // nothing of a prompt has to survive cmd.exe.
      const own = process.platform === 'win32' && path && ownPath(cfg)[0] && P.dirname(path).toLowerCase() === ownPath(cfg)[0].toLowerCase() ? builtins.find((d) => d.command === def.command) : null;
      const kept = own && managedOf(cfg.stateDir, own.id);
      if (kept && (!kept.script || fs.existsSync(kept.node))) Object.assign(resolved, { start: [...(kept.script ? [kept.node] : []), P.join(kept.path, kept.target)], startEnv: kept.env || {} });
      const names = !checked.resume && def.conversationArgs ? await versionOf(def.modelProvider ? builtins.find((d) => d.id === def.modelProvider.driver) : def).catch(() => null) : null;
      // ghostdev's own tools go to every session, so a CLI too old for the option must start without them.
      const mcpSince = traits.trait(def, 'mcpSince');
      const version = mcpSince ? names || await versionOf(def.modelProvider ? builtins.find((d) => d.id === def.modelProvider.driver) : def).catch(() => null) : null;
      const takesMcp = !mcpSince || (!!version && compareVersions(version, mcpSince) >= 0);
      const chooses = !!names && compareVersions(names, def.conversationArgs.since) >= 0;
      return {
        agent: resolved, prompted: !!checked.prompt,
        // -> { argv, stdin, conversation }: the id of the conversation this starts, when it was chosen.
        command(settingsFile, extra) {
          const newConversation = chooses ? crypto.randomUUID() : null;
          // What the user asked for (their MCP servers) is passed on whatever the version.
          const more = Object.assign({}, extra, { newConversation }, takesMcp ? null : { indexFile: null }, takesMcp || (extra && extra.mcpAsked) ? null : { mcpFile: null });
          return Object.assign(buildCommand(resolved, checked, settingsFile, more, traits), { conversation: newConversation });
        }
      };
    },

    save(input) {
      const body = input && typeof input.agentDef === 'object' && input.agentDef ? input.agentDef : input;
      let id = body.id;
      if (id !== undefined && (typeof id !== 'string' || !ID_RE.test(id))) throw new HttpError(400, 'id may use a-z, 0-9 and "-"', { code: 'agent.id', params: {} });
      if (id && (builtins.some((d) => d.id === id) || id === 'fake' || (providers() && providers().has(id)))) throw new HttpError(400, 'built-in agents cannot be changed', { code: 'agent.builtin', params: {} });
      const def = customDefinition(body);
      if (!id) do { id = newId(); } while (providers() && providers().has(id));
      store.update('agents', (all = {}) => {
        if (Object.keys(all).length >= 50 && !all[id]) throw new HttpError(400, 'too many agents', { code: 'agent.tooMany', params: { max: 50 } });
        all[id] = def;
        return all;
      });
      found.delete(def.command);
      return describe(get(id));
    },

    remove(id) {
      if (builtins.some((d) => d.id === id)) throw new HttpError(400, 'built-in agents cannot be removed', { code: 'agent.builtinRemove', params: {} });
      if (!get(id) || provided(id)) throw new HttpError(404, 'no such agent', { code: 'agent.notFound', params: {} });
      store.update('agents', (all) => { delete all[id]; });
      return { ok: true };
    }
  };
}

module.exports = { createAgents, buildCommand, checkOptions, resumeKind, MAX_PROMPT, BUILTINS };
