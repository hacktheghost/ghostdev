'use strict';
// What each agent CLI can do, asked by capability and never by name. The facts are declared on
// the built-in definitions in agents.js; here is how they are read. A custom agent that runs a
// known command ("my-agy" running /opt/bin/agy) is that CLI: it takes the same traits.
//
// Declared on a definition, all optional:
//   provider     whose account the agent draws on (models.js, the interface's names and marks)
//   chat         the chat adapter that reads its conversation (modules/chat/adapters.js)
//   log          true when that record also tells the state of the session (agent-logs.js)
//   endOptions   true when a positional prompt needs "--" before it
//   readOnly     the arguments that start it unable to edit files, or as near as it has: a
//                command it runs may still write, once the user allows it
//   trust        { args(dir), unless: [options] }: trust a folder for this session only
//   modelSwitch  { command, savesDefault, menu }: what to type to change the model in a session;
//                "{model}" is replaced, `menu` means the agent asks for the model itself
//   modelList    { args, format, input, account }: how to ask it for its models (model-listing.js);
//                `account` when the answer is what the account in use can start
//   usage        where ghostdev reads the limits of its account: 'statusline', 'log', 'command',
//                'file' (records the CLI writes locally, as Qwen Code's ~/.qwen/usage/; its plan's limit
//                comes from its /usage screen, usage-qwen-screen.js)
//   features     what the CLI itself can do: { images (paste one), mcp, subagents, plan, sandbox,
//                webSearch, imageGeneration }; null, or no `features`, is not known
//   filePath     how a file is named in its prompt: 'mention' (@path; images as a plain path, which it
//                turns into a picture), or absent for a plain path, quoted when it has to be
//   mcpArg       the option that takes a file of MCP servers for one session (launch.js)
//   mcpArgs      the same for a CLI that wants more than that: its arguments, with {file} (that
//                file) and {url} (the address of ghostdev's MCP server) in them. The token is in
//                neither: a CLI that reads no file is told the name of the variable that holds it
//   mcpSince     the least version mcpArg, mcpArgs and indexArgs are used with; older or unknown: without
//   mcpEntry     what its entry in that file has besides the usual
//   indexArgs    for a CLI without MCP: the arguments that add the file {index} (AGENTS.md of the
//                skill, what ghostdev can do) to what it knows from the start
//   screen       { asks, busy, limit, prompt }: how its screen reads where nothing better tells
//   quit         what to type at its prompt to end it (its own command: /exit in the commands page of
//                Claude Code, /quit in the sources of Codex, Gemini CLI and Qwen Code and in Kiro's
//                reference, /exit in the text of agy). Absent: its session is just closed
//   sources      where the above was read; docs/qa/agent-parity.md has the addresses
const P = require('path');

const commandName = (command) => P.win32.basename(String(command || '').trim()).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();

// Dialogs that wait for an answer, in agents that declare none of their own. Narrow on purpose:
// prose that ends in a question is a finished turn.
const GENERIC_ASKS = [
  /^\s*[│┃|]?\s*[❯›>●▶]\s*1\.\s*(?:Yes|Allow|Approve)\b/im,
  /\[y\/n\]\s*:?\s*$|\(y\/n\)\s*:?\s*$/im,
  /Waiting for user confirmation/i,
  /^\s*[│┃|]?\s*Do you trust (?:the contents of this project|the files in this folder)\?/im
];
const QUESTION = /^\s*[│┃|]?\s*[△▲!]?\s*((?:Would you like|Do you want|Do you trust|Allow|Approve|Apply|Permission required)[^\n│┃|]{0,160})/im;

const FEATURES = { images: null, mcp: null, subagents: null, plan: null, sandbox: null, webSearch: null, imageGeneration: null };

function createTraits(builtins) {
  const byCommand = new Map();
  for (const def of builtins) if (def.command && def.id !== 'fake') byCommand.set(commandName(def.command), def);

  // The built-in whose CLI `def` runs, or null. Reporting through Claude Code's hooks is being
  // Claude Code, whatever the command is called.
  function family(def) {
    if (!def || def.id === 'shell') return null;
    if (def.detect === 'claude-hooks') return builtins.find((d) => d.id === 'claude') || null;
    return builtins.find((d) => d.id === def.id) || byCommand.get(commandName(def.command)) || null;
  }
  const trait = (def, key) => {
    if (def && def[key] !== undefined) return def[key];
    const base = family(def);
    return base && base[key] !== undefined ? base[key] : null;
  };

  // What the interface asks about: plain data, sent with GET /agents.
  function capabilities(def) {
    const hooks = def.detect === 'claude-hooks';
    const base = family(def);
    const chat = trait(def, 'chat');
    const log = !hooks && !!trait(def, 'log');
    // Claude Code's conversation is found through its hooks: without them there is none.
    const adapter = chat === 'claude' && !hooks ? null : chat;
    const shell = def.id === 'shell';
    const change = trait(def, 'modelSwitch');
    return {
      family: base ? base.id : null,
      state: shell ? null : hooks ? 'hooks' : log ? 'log' : 'screen',
      approvals: shell ? null : hooks ? 'cards' : 'terminal',
      chat: adapter || null,
      resume: !def.resumeArgs ? null : def.resumeSessionArgs ? 'conversation' : 'latest',
      model: def.modelArg ? true : false,
      modelSwitch: !change ? null : change.menu ? 'menu' : 'command',
      modelSaved: !!(change && change.savesDefault),
      permissionModes: def.permissionModes ? Object.keys(def.permissionModes) : [],
      readOnly: !shell && !!trait(def, 'readOnly'),
      prompt: !def.promptArg || def.promptArg === 'none' ? null : def.promptArg === 'stdin' ? 'stdin' : 'argument',
      context: hooks || log && trait(def, 'context') === true,
      files: hooks ? 'events' : 'output',
      usage: trait(def, 'usage'),
      features: shell ? null : Object.assign({}, FEATURES, trait(def, 'features'))
    };
  }

  return { family, trait, capabilities };
}

// The last lines with something on them: a dialog is at the bottom of the screen, and the
// conversation above it may quote one.
const tail = (text, n) => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').filter((l) => l.trim()).slice(-n).join('\n');

// What a screen says about an agent without hooks: { asks: detail | null, busy, limit,
// limitText }. `screen` is the trait; an agent without one is read with the generic dialogs
// only. limitText is what matched a limit pattern, for the sentence to be read from it.
function readScreen(screen, text) {
  const bottom = tail(text, 18);
  const match = (list) => (list || []).some((re) => re.test(bottom));
  const asking = match((screen && screen.asks) || GENERIC_ASKS);
  const question = asking ? QUESTION.exec(bottom) : null;
  const limit = match(screen && screen.limit);
  return {
    asks: asking ? (question ? question[1].trim() : 'Waiting for an answer') : null,
    busy: !asking && match(screen && screen.busy),
    limit, limitText: limit ? bottom : null
  };
}

// Which rules the program in front of a terminal reads a word by: 'powershell', 'cmd', 'gitbash',
// 'posix', or null on Windows for one that is not a known shell. `command` is the `cmd` of the
// session (sessions.js), which follows a shell started inside another one.
function quotingOf(command, platform = process.platform) {
  const name = commandName(command);
  if (name === 'pwsh' || name === 'powershell') return 'powershell';
  if (platform !== 'win32') return 'posix';
  if (name === 'cmd') return 'cmd';
  return ['bash', 'sh', 'zsh', 'fish'].includes(name) ? 'gitbash' : null;
}

// For cmd.exe. It replaces the "%NAME%" of a variable that is set before it looks at quotes, and
// its prompt has no escape for "%": "%%" is one only in batch files. But whatever stands between
// the two signs is the name, so a "^" there makes it the name of nothing, and the text stays. The
// "^" itself goes away in the next pass, though only outside quotes: they are closed for the one
// character behind it. "a %NAME% b" -> "a %"^N"AME% b"; the program puts the pieces together to
// the path again. That character is not one that would end the word outside quotes, and is not
// behind a "\\", which would take the closing quote for itself. (Where there is none, as in "%\\A%",
// the name is left whole: nobody has a variable called that.)
function cmdQuoted(path) {
  const pieces = path.split('%');
  const last = pieces.length - 1;
  return `"${pieces.map((name, i) => (i === 0 || i === last ? name
    : name.replace(/(^|[^\\])([^\s,;=\\])/u, (all, before, one) => `${before}"^${one}"`))).join('%')}"`;
}

// A path as its reader takes one word: as it is when nothing in it is special, else quoted.
// `shell` is a quotingOf() where a shell reads it, and undefined where an agent does.
//
// On Windows no path can contain a double quote. At a shell there the path is always quoted: Git
// Bash would drop the backslashes of a bare one. Double quotes do for most paths in every shell.
//   PowerShell   reads "$" and "`" in double quotes, and takes curly quotes for quotes: single
//                ones then, where each single quote, curly or not, is written twice
//   cmd.exe      knows double quotes only, and "$", "`", "!" and "\\" are plain text in them; for
//                "%" see cmdQuoted()
//   Git Bash     reads "$", "`", "!" and "\\" in double quotes: single ones then
//   not known    single quotes where double ones let something through in PowerShell or Git Bash
function quotePath(path, platform = process.platform, { shell } = {}) {
  const posix = () => `'${path.replace(/'/g, "'\\''")}'`;
  const powershell = () => `'${path.replace(/['\u2018-\u201b]/g, '$&$&')}'`;
  if (platform !== 'win32') {
    if (shell === 'powershell') return /^[\w%+=:./-]+$/.test(path) ? path : powershell(); // "," makes a list there
    return /^[\w@%+=:,./-]+$/.test(path) ? path : posix();
  }
  const double = `"${path}"`;
  if (shell === undefined) return /^[\w.:\\/+-]+$/.test(path) ? path : double;
  if (shell === 'powershell') return /[$`\u201c-\u201e]/.test(path) ? powershell() : double;
  if (shell === 'cmd') return cmdQuoted(path);
  if (!/^\\\\|[$`!]/.test(path)) return double;
  return shell === 'gitbash' ? posix() : path.includes("'") ? double : `'${path}'`;
}
// How a file is put into the prompt of an agent with this `filePath` trait. file: { path, image },
// and shell: a quotingOf() where no agent but a shell reads it.
// A path that would need quotes is not mentioned but written: how "@" takes one is not documented.
function promptPath(form, { path, image = false, shell }, platform = process.platform) {
  const plain = quotePath(path, platform, { shell });
  return form === 'mention' && !image && plain === path ? `@${path}` : plain;
}

module.exports = { quotingOf, quotePath, promptPath, createTraits, commandName, readScreen };
